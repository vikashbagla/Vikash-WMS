// ============================================================================
// scalp-dash.js — the Scalp module's new dashboard (Scalp Dashboard Plan v2).
//
// Three pages in one family tab: Dashboard (status, filters, saved views, tiles,
// charts, positions, closed rungs), Activity (alerts, orders, signals and events,
// log) and Controls (strategies with their books, settings and action modals).
//
// Rules this file keeps (plan §3):
//   - every figure comes from scalp-calc.js (one definition, shared with the phone);
//   - one database trip per refresh: scalp_dash_read (migration 207) via wmsStore;
//   - the open book is never filtered; live and paper never mix;
//   - the page reads, the engine decides: every action that trades goes to wms-scalp;
//   - amounts use the app's unit and F4 switch (formatAmount); prices are never scaled.
// Rule A.1.2: var declarations. All ids / classes start with "sd".
// ============================================================================
'use strict';

var SD_VERSION = '1.0.0';
var SD_KEY = 'wms.scalpDash.v1';
var SD_RANGES = ['1d', '1w', '1m', '3m', '6m', 'YTD', '1y', 'All'];

var _sd = {
    data: null, loading: false, err: null, engineVersion: null,
    activity: { orders: null, signals: null, events: null, log: null, loadedAt: 0 },
    chase: null, pills: {}, vm: null, vmReady: false, timer: null
};

// What the page remembers between visits (plan §4 "Remembers how you left it").
var _sdUi = {
    page: 'dashboard', mode: 'live', range: 'All', custom: null,
    filters: { strategies: [], books: [], direction: [] },
    collapsed: { c6: true, c7: true }, c1Books: [], c1Gran: 'day', c2Books: [], c4Books: {},
    expanded: {}, closedExpanded: {}, activityTab: 'alerts', showRetired: false, closedDay: null,
    stratClosed: {}   // Controls: strategy cards collapsed to their header row (owner 13-Dec)
};
(function sdRestore() {
    try {
        var s = JSON.parse(localStorage.getItem(SD_KEY) || '{}');
        Object.keys(s).forEach(function (k) { if (k in _sdUi) _sdUi[k] = s[k]; });
        _sdUi.filters = Object.assign({ strategies: [], books: [], direction: [] }, _sdUi.filters || {});
    } catch (e) { /* private mode — defaults */ }
})();
function sdSave() { try { localStorage.setItem(SD_KEY, JSON.stringify(_sdUi)); } catch (e) {} }

// ── small helpers ──────────────────────────────────────────────────────────
function sdEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
}
function sdAmt(v) { return (typeof formatAmount === 'function') ? formatAmount(Number(v) || 0) : String(Math.round(v)); }
function sdAmtCls(v) { v = Number(v) || 0; return v > 0 ? 'sd-pos' : (v < 0 ? 'sd-neg' : ''); }
function sdMoney(v) { return '<span class="' + sdAmtCls(v) + '">' + sdAmt(v) + '</span>'; }
/** Prices are never scaled: MCX in whole rupees, NSE to 2 decimals (plan §6). */
function sdPx(v, exch) {
    if (v == null || v === '' || !isFinite(Number(v)) || Number(v) === 0) return '-';
    var d = (exch === 'MCX') ? 0 : 2;
    return Number(v).toLocaleString('en-IN', { minimumFractionDigits: d, maximumFractionDigits: d });
}
function sdExch(sym) { return String(sym || '').split(':')[0]; }
function sdInt(v) { return Number(v || 0).toLocaleString('en-IN'); }
function sdPct(v, dp) { if (v == null || !isFinite(v)) return '-'; var s = Math.abs(v).toFixed(dp == null ? 2 : dp) + '%'; return v < 0 ? '(' + s + ')' : s; }
var SD_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function sdD(dateStr) { if (!dateStr) return '-'; var p = String(dateStr).slice(0, 10).split('-'); return p[2] + '-' + SD_MON[Number(p[1]) - 1]; }
function sdDT(iso) {
    if (!iso) return '-';
    var t = new Date(new Date(iso).getTime() + 330 * 60000).toISOString();
    return sdD(t.slice(0, 10)) + ' ' + t.slice(11, 16);
}
function sdAge(iso, now) {
    if (!iso) return '-';
    var h = ((now || Date.now()) - new Date(iso).getTime()) / 3600000;
    if (h < 1) return Math.max(1, Math.round(h * 60)) + ' min';
    if (h < 48) return h.toFixed(h < 10 ? 1 : 0) + ' h';
    return (h / 24).toFixed(1) + ' d';
}
function sdHours(h) { if (h == null) return '-'; return h < 48 ? h.toFixed(1) + ' h' : (h / 24).toFixed(1) + ' d'; }
function sdUnitCaption() { return (typeof getUnitDescription === 'function') ? getUnitDescription() : '₹'; }
function sdToast(msg, type) { if (typeof showAlert === 'function') showAlert(msg, type || 'info', 3500); }

// ── data: one trip per refresh, through the app's data store (plan §11) ────
if (typeof wmsStore !== 'undefined' && !wmsStore.isRegistered('scalpDash')) {
    wmsStore.register('scalpDash', {
        policy: 'always-fresh',                         // live data: rungs, orders, alerts
        keyBy: function (p) { return (p && p.mode) || 'live'; },
        loader: async function (p) {
            var r = await fetch(SUPABASE_URL + '/rest/v1/rpc/scalp_dash_read', {
                method: 'POST', headers: wmsHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ p_mode: (p && p.mode) || 'live', p_dev: window.WMS_ENV === 'dev' })
            });
            if (!r.ok) throw new Error('scalp_dash_read: HTTP ' + r.status + ' — ' + (await r.text()).slice(0, 200));
            return await r.json();
        }
    });
}

async function sdLoad() {
    _sd.loading = true;
    try {
        _sd.data = (typeof wmsStore !== 'undefined')
            ? await wmsStore.get('scalpDash', { mode: _sdUi.mode })
            : null;
        _sd.err = null;
        sdIndex();
        sdSubscribePrices();
    } catch (e) {
        _sd.err = e && e.message || String(e);
    } finally { _sd.loading = false; }
}

/** Lookups built once per load. */
function sdIndex() {
    var d = _sd.data || {};
    d.booksById = {}; (d.books || []).forEach(function (b) { d.booksById[b.id] = b; });
    d.stratById = {}; (d.strategies || []).forEach(function (s) { d.stratById[s.id] = s; });
    d.lastClose = ScalpCalc.lastCloses(d.closes);
    d.nowMs = Date.now();
}

// ── live prices: the feed the app already runs (plan principle 7) ──────────
function sdSymbols() {
    var d = _sd.data || {}; var set = {};
    (d.rungs || []).forEach(function (r) { if (ScalpCalc.isOpen(r) && r.symbol) set[r.symbol] = 1; });
    (d.books || []).forEach(function (b) { if (b.contract && b.contract.symbol) set[b.contract.symbol] = 1; });
    return Object.keys(set);
}
function sdSubscribePrices() {
    if (typeof wmsRegisterRefreshSymbolProvider === 'function') {
        wmsRegisterRefreshSymbolProvider('scalp_dash', function () {
            return sdSymbols().map(function (s) { return { fyersKey: s, cacheKey: s.replace(/^[A-Z]+:/, '') }; });
        });
    }
    if (typeof wmsBuildRefreshSymbols === 'function') wmsBuildRefreshSymbols();
    if (typeof wmsStartRefreshTimer === 'function' && typeof wmsIsRefreshWindow === 'function'
        && wmsIsRefreshWindow() && window.fyersToken) wmsStartRefreshTimer();
}
/**
 * Live prices only. A price the app saved from an earlier session (`_saved`) is NOT live — it can be days old
 * (seen 12-Dec: the "MCX:" key held an old GOLDM price while the bare key held Friday's close). Without a live
 * price the figures fall back to the last stored close from the database (scalp_dash_read), labelled "last close".
 */
function sdLtp() {
    var out = {}; var cache = window.wmsLivePrices || {};
    function live(rec) { return rec && typeof rec.lp === 'number' && rec.lp > 0 && !rec._saved; }
    sdSymbols().forEach(function (s) {
        var a = cache[s.replace(/^[A-Z]+:/, '')], b = cache[s];
        var rec = live(a) ? a : (live(b) ? b : null);
        if (rec) out[s] = rec.lp;
    });
    return out;
}
/** Called on every shared price cycle (automation.js autoOnSharedRefresh). */
function scalpDashOnPrices() {
    if (!sdActive() || _sdUi.page !== 'dashboard' || !_sd.data) return;
    sdRenderTiles(); sdRenderPositions(); sdRenderC4();
}
function sdActive() { var p = document.getElementById('au-fam-scalpdash'); return !!(p && p.classList.contains('active')); }

// ── entry point (automation.js autoSwitchFamily) ──────────────────────────
async function scalpDashOpen() {
    sdInjectStyles();
    var root = document.getElementById('sd-root');
    if (!root) return;
    if (!root.dataset.built) { root.innerHTML = sdShellHtml(); root.dataset.built = '1'; sdWireShell(); }
    sdShowPage(_sdUi.page, true);
    await sdRefresh();
    if (!_sd.engineVersion) sdEngineHealth();
}
async function sdRefresh() {
    var btn = document.getElementById('sd-refresh'); if (btn) btn.disabled = true;
    await sdLoad();
    if (btn) btn.disabled = false;
    sdRenderAll();
}
function sdRenderAll() {
    sdRenderStatus();
    if (_sd.err) {
        ['dashboard', 'activity', 'controls'].forEach(function (p) {
            var el = document.getElementById('sd-page-' + p);
            if (el) el.innerHTML = '<div class="sd-error"><b>⛔ Scalp data could not be loaded.</b><div>' + sdEsc(_sd.err)
                + '</div><div>This page is showing NOTHING, not "no trades". Do not read it as a flat book.</div></div>';
        });
        var root = document.getElementById('sd-root'); if (root) root.dataset.built = '';
        return;
    }
    if (_sdUi.page === 'dashboard') sdRenderDashboard();
    else if (_sdUi.page === 'activity') sdRenderActivity();
    else sdRenderControls();
}
async function sdEngineHealth() {
    try {
        var r = await fetch(SUPABASE_URL + '/functions/v1/wms-scalp', {
            method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action: 'health' })
        });
        var j = await r.json();
        var m = j && j.version ? String(j.version).match(/\d+\.\d+\.\d+/) : null;
        _sd.engineVersion = m ? m[0] : (j && j.version ? String(j.version) : '?');
    } catch (e) { _sd.engineVersion = 'unreachable'; }
    sdRenderStatus();
}

// ── shell ──────────────────────────────────────────────────────────────────
function sdShellHtml() {
    // Pinned block (your call 13-Dec): title + page buttons, status strip and, on the Dashboard, the filter bar and saved views
    return '<div class="sd-pin" id="sd-pin"><div class="sd-head"><h2>🧪 Scalp</h2>'
        + '<div class="sd-pages">'
        + ['dashboard', 'activity', 'controls'].map(function (p) {
            return '<button class="sd-pagebtn" data-page="' + p + '">' + p.charAt(0).toUpperCase() + p.slice(1) + '</button>';
        }).join('')
        + '</div><span class="sd-sp"></span><span class="sd-ver">wms-scalp dashboard ' + SD_VERSION + '</span>'
        + '<button class="sd-btn" id="sd-refresh" title="Read everything again">↻ Refresh</button></div>'
        + '<div class="sd-status" id="sd-status"></div>'
        + '<div id="sd-pinslot"><div class="sd-fbar" id="sd-fbar"></div><div class="sd-views" id="sd-views"></div></div></div>'
        + '<div class="sd-page" id="sd-page-dashboard"></div>'
        + '<div class="sd-page" id="sd-page-activity"></div>'
        + '<div class="sd-page" id="sd-page-controls"></div>'
        + '<div id="sd-modal-host"></div>';
}
function sdWireShell() {
    document.querySelectorAll('.sd-pagebtn').forEach(function (b) {
        b.addEventListener('click', function () { sdShowPage(b.dataset.page); });
    });
    document.getElementById('sd-refresh').addEventListener('click', function () { sdRefresh(); });
}
function sdShowPage(p, noRender) {
    _sdUi.page = p; sdSave();
    var slot = document.getElementById('sd-pinslot'); if (slot) slot.style.display = p === 'dashboard' ? '' : 'none';
    document.querySelectorAll('.sd-pagebtn').forEach(function (b) { b.classList.toggle('on', b.dataset.page === p); });
    ['dashboard', 'activity', 'controls'].forEach(function (x) {
        var el = document.getElementById('sd-page-' + x); if (el) el.style.display = (x === p) ? '' : 'none';
    });
    if (!noRender && _sd.data) sdRenderAll();
}

// ── A. header status strip (plan §5 A) ─────────────────────────────────────
function sdRenderStatus() {
    var el = document.getElementById('sd-status'); if (!el) return;
    var d = _sd.data;
    var chips = [];
    chips.push(_sdUi.mode === 'live' ? '<span class="sd-chip sd-chip-live">● LIVE</span>' : '<span class="sd-chip sd-chip-paper">● PAPER</span>');
    if (!d) { el.innerHTML = chips.join('') + (_sd.err ? '<span class="sd-chip sd-chip-crit">not loaded</span>' : '<span class="sd-chip">Loading…</span>'); return; }
    // Heartbeat ages are measured at the moment the data was read (server time), so an idle page
    // does not drift to amber/red on its own — Refresh re-reads.
    var now = d.now ? new Date(d.now).getTime() : Date.now();
    function hb(id) { return (d.heartbeats || []).filter(function (h) { return h.id === id; })[0]; }
    function ageDot(h, amberMin, redMin) {
        if (!h || !h.updated_at) return { cls: 'r', txt: 'no heartbeat' };
        var m = (now - new Date(h.updated_at).getTime()) / 60000;
        var s = m < 1 ? Math.round(m * 60) + ' s' : Math.round(m) + ' min';
        return { cls: m < amberMin ? 'g' : (m < redMin ? 'a' : 'r'), txt: s };
    }
    var ev = _sd.engineVersion;
    chips.push('<span class="sd-chip" title="wms-scalp health check"><i class="sd-dot ' + (ev && ev !== 'unreachable' ? 'g' : (ev ? 'r' : 'o')) + '"></i>Engine ' + sdEsc(ev || '…') + '</span>');
    var drv = ageDot(hb(2), 2, 5);
    chips.push('<span class="sd-chip" title="Scalp driver (wms-scalp-ws) heartbeat age — green under 2 min, amber 2–5, red over 5"><i class="sd-dot ' + drv.cls + '"></i>Driver ' + drv.txt + '</span>');
    // Each book's own order service (Scalp on Any Broker Plan v1, phase 4; migration 236): one dot for all of them —
    // the worst — and each service's state in the tooltip. A book without an account counts as the Fyers service.
    var resting = (d.rungs || []).filter(function (r) { return ScalpCalc.tpState(r) === 'green'; }).length;
    var svcNames = []; (d.books || []).forEach(function (b) { var s = (b.account && b.account.service) || 'wms-fyers'; if (svcNames.indexOf(s) < 0) svcNames.push(s); });
    if (!svcNames.length) svcNames.push('wms-fyers');
    var rank = { g: 0, a: 1, o: 1, r: 2 }, worst = 'g', tips = [];
    svcNames.forEach(function (name) {
        var h = (d.heartbeats || []).filter(function (x) { return x.service === name; })[0] || (name === 'wms-fyers' ? hb(3) : null);
        var a = ageDot(h, 3, 10);
        if (h && h.ws_status !== 'subscribed' && h.ws_status !== 'streaming') a.cls = 'r';
        if (rank[a.cls] > rank[worst]) worst = a.cls;
        tips.push(name + ': ' + (h ? h.ws_status : 'no heartbeat') + ', last beat ' + a.txt + ' ago');
    });
    chips.push('<span class="sd-chip" title="Order service' + (svcNames.length > 1 ? 's' : '') + ' of the books shown — ' + sdEsc(tips.join(' · ')) + '"><i class="sd-dot ' + worst + '"></i>Orders · ' + resting + ' resting</span>');
    chips.push('<span class="sd-chip" title="Shown only — switched on the Health page"><i class="sd-dot ' + (d.kill_switch ? 'r' : 'g') + '"></i>Kill switch ' + (d.kill_switch ? 'ON' : 'off') + '</span>');
    var mk = {};
    (d.books || []).forEach(function (b) { if (b.contract) mk[b.contract.exchange || sdExch(b.contract.symbol)] = mk[b.contract.exchange || sdExch(b.contract.symbol)] || !!b.contract.market_open; });
    Object.keys(mk).sort().forEach(function (x) { chips.push('<span class="sd-chip"><i class="sd-dot ' + (mk[x] ? 'g' : 'o') + '"></i>' + x + ' ' + (mk[x] ? 'open' : 'closed') + '</span>'); });
    // Open alerts = warnings and critical ones not yet resolved; info notes (fills) are history, never "open".
    var open = (d.alerts || []).filter(function (a) { return !a.resolved_at && a.severity !== 'info'; });
    var crit = open.filter(function (a) { return a.severity === 'critical'; }).length;
    chips.push('<span class="sd-chip sd-click ' + (crit ? 'sd-chip-crit' : '') + '" id="sd-alerts-chip" title="Scalp alerts — open Activity › Alerts">'
        + (open.length ? (crit ? '⛔ ' : '⚠ ') + open.length + ' open alert' + (open.length > 1 ? 's' : '') + (crit ? ' · ' + crit + ' critical' : '') : '✓ 0 alerts') + '</span>');
    (d.books || []).forEach(function (b) {
        var s = d.stratById && d.stratById[b.strategy_id]; if (!s || !b.contract || !b.enabled) return;
        var rd = ScalpCalc.rollDay(b.contract.expiry, s.params && s.params.roll_days_before, b.contract.open_days);
        if (ScalpCalc.rollSoon(rd, now)) chips.push('<span class="sd-chip sd-chip-amber" title="Roll day (trading days before expiry, expiry = day 1)">'
            + sdEsc(s.params.underlying || s.code) + ' rolls ' + sdD(rd) + ' ' + sdEsc(s.params.roll_time || '') + '</span>');
    });
    var last = null;
    (d.rungs || []).forEach(function (r) { [r.entry_at, r.exit_at].forEach(function (t) { if (t && (!last || t > last)) last = t; }); });
    chips.push('<span class="sd-chip">Last activity ' + (last ? sdDT(last) : '-') + '</span>');
    el.innerHTML = chips.join('');
    var ac = document.getElementById('sd-alerts-chip');
    if (ac) ac.addEventListener('click', function () { _sdUi.activityTab = 'alerts'; sdShowPage('activity'); });
}

// ============================================================================
// DASHBOARD PAGE
// ============================================================================
function sdRange() { return ScalpCalc.rangeBounds(_sdUi.range === 'custom' ? 'custom' : _sdUi.range, Date.now(), _sdUi.custom); }
function sdRangeLabel() {
    if (_sdUi.range === 'custom' && _sdUi.custom) return sdD(_sdUi.custom.from) + ' – ' + (_sdUi.custom.to ? sdD(_sdUi.custom.to) : 'now');
    return _sdUi.range;
}
/** Rungs after the filter bar (closed-set figures only — the open book is never filtered). */
function sdFiltered() { return ScalpCalc.filterRungs((_sd.data || {}).rungs, _sdUi.filters); }
/** Open rungs that pass Strategy / Books / Direction — never the time range (owner 14-Dec: open figures follow the view). */
function sdOpenShown() { return sdFiltered().filter(ScalpCalc.isOpen); }
/** Does a book pass Strategy / Books / Direction? (books with no open rung, for the positions table) */
function sdBookShown(b) {
    var f = _sdUi.filters, s = (_sd.data.stratById || {})[b.strategy_id];
    if (f.strategies.length && f.strategies.indexOf(b.strategy_id) < 0) return false;
    if (f.books.length && f.books.indexOf(b.id) < 0) return false;
    if (f.direction.length) { var dir = String(((s || {}).params || {}).direction || 'long').toLowerCase(); if (f.direction.indexOf(dir) < 0) return false; }
    return true;
}
/** Caption: 'whole open book' when nothing is picked, else 'open in this view'. */
function sdOpenScope() { var f = _sdUi.filters; return (f.strategies.length || f.books.length || f.direction.length) ? 'open in this view' : 'whole open book'; }
function sdVisibleStrategies() {
    var d = _sd.data || {}; var f = _sdUi.filters;
    return (d.strategies || []).filter(function (s) {
        if (f.strategies.length && f.strategies.indexOf(s.id) < 0) return false;
        if (f.direction.length && f.direction.indexOf(String(s.params && s.params.direction || 'long').toLowerCase()) < 0) return false;
        var books = (d.books || []).filter(function (b) { return b.strategy_id === s.id; });
        var hasOpen = (d.rungs || []).some(function (r) { return r.strategy_id === s.id && ScalpCalc.isOpen(r); });
        return hasOpen || (!s.hidden && books.some(function (b) { return !b.hidden; }));
    });
}

function sdRenderDashboard() {
    var el = document.getElementById('sd-page-dashboard'); if (!el) return;
    if (!el.dataset.built) {
        el.innerHTML = ''
            + '<div class="sd-tiles" id="sd-tiles"></div>'
            + '<div class="sd-card sd-coll" data-key="c1" id="sd-c1"></div>'
            + '<div class="sd-c4grid" id="sd-c4"></div>'
            + '<div class="sd-card sd-coll" data-key="c2" id="sd-c2"></div>'
            + '<div class="sd-grid2"><div class="sd-card sd-coll" data-key="c6" id="sd-c6"></div><div class="sd-card sd-coll" data-key="c7" id="sd-c7"></div></div>'
            + '<div class="sd-section" id="sd-pos"></div>'
            + '<div class="sd-section" id="sd-closed"></div>';
        el.dataset.built = '1';
        sdBuildFilterBar();
        sdBuildViews();
    } else {
        sdSyncFilterBar();
    }
    sdRenderTiles();
    sdRenderC1();
    sdRenderC4();
    sdRenderC2();
    sdRenderC6();
    sdRenderC7();
    sdRenderPositions();
    sdRenderClosed();
}

// ── B. filter bar (plan §5 B) ──────────────────────────────────────────────
function sdBuildFilterBar() {
    var el = document.getElementById('sd-fbar'); if (!el) return;
    el.innerHTML = '<span class="sd-fl">Mode</span><span class="sd-seg" id="sd-mode">'
        + ['live', 'paper'].map(function (m) { return '<span data-v="' + m + '">' + (m === 'live' ? 'Live' : 'Paper') + '</span>'; }).join('') + '</span>'
        + '<span class="sd-fl">Range</span><span class="sd-seg" id="sd-range">'
        + SD_RANGES.map(function (r) { return '<span data-v="' + r + '">' + r + '</span>'; }).join('') + '</span>'
        + '<span class="sd-ddwrap"><button class="sd-dd" id="sd-others">Others</button><div class="sd-pop" id="sd-others-pop" style="display:none">'
        + '<span class="sd-wp" data-v="FY">FY</span><span class="sd-wp" data-v="custom">Custom 📅</span>'
        + '<div class="sd-custom" id="sd-custom" style="display:none"><input type="date" id="sd-cfrom"> – <input type="date" id="sd-cto"><button class="sd-btn" id="sd-capply">Apply</button></div>'
        + '</div></span>'
        + '<span class="sd-pf" id="sd-pf-strategy"></span><span class="sd-pf" id="sd-pf-books"></span><span class="sd-pf" id="sd-pf-direction"></span>'
        + '';
    el.querySelectorAll('#sd-mode span').forEach(function (s) {
        s.addEventListener('click', async function () {
            if (_sdUi.mode === s.dataset.v) return;
            _sdUi.mode = s.dataset.v; _sdUi.filters.books = []; sdSave(); sdMarkViewDirty();
            await sdRefresh();
        });
    });
    el.querySelectorAll('#sd-range span').forEach(function (s) {
        s.addEventListener('click', function () { _sdUi.range = s.dataset.v; _sdUi.closedDay = null; sdSave(); sdMarkViewDirty(); sdRenderDashboard(); });
    });
    var pop = document.getElementById('sd-others-pop');
    document.getElementById('sd-others').addEventListener('click', function (e) { e.stopPropagation(); pop.style.display = pop.style.display === 'none' ? '' : 'none'; });
    pop.addEventListener('click', function (e) { e.stopPropagation(); });
    document.addEventListener('click', function () { if (pop) pop.style.display = 'none'; });
    pop.querySelectorAll('.sd-wp').forEach(function (w) {
        w.addEventListener('click', function () {
            if (w.dataset.v === 'FY') { _sdUi.range = 'FY'; pop.style.display = 'none'; sdSave(); sdMarkViewDirty(); sdRenderDashboard(); return; }
            document.getElementById('sd-custom').style.display = '';
            var c = _sdUi.custom || {}; document.getElementById('sd-cfrom').value = c.from || ''; document.getElementById('sd-cto').value = c.to || '';
        });
    });
    document.getElementById('sd-capply').addEventListener('click', function () {
        var f = document.getElementById('sd-cfrom').value, t = document.getElementById('sd-cto').value;
        if (!f) { sdToast('Pick a from date', 'error'); return; }
        _sdUi.range = 'custom'; _sdUi.custom = { from: f, to: t || null }; pop.style.display = 'none'; sdSave(); sdMarkViewDirty(); sdRenderDashboard();
    });
    sdBuildPills();
    sdSyncFilterBar();
}
/** App pill filters (wmsPillSearch) without the chosen-pill row: the field shows a short summary (plan §5 D "Drop-downs"). */
function sdPill(hostId, label, items, sel, onChange) {
    var host = document.getElementById(hostId); if (!host || typeof wmsPillSearch !== 'function') return null;
    var pf = wmsPillSearch(host, { label: label, placeholder: '', items: items, selectedIds: sel, onChange: function () { sdPillSummary(pf, host, items, sel); onChange(); } });
    sdPillSummary(pf, host, items, sel);
    if (pf) pf._sdSum = function () { sdPillSummary(pf, host, items, sel); };   // re-run after a saved view changes the picks
    return pf;
}
function sdPillSummary(pf, host, items, sel) {
    var inp = host.querySelector('.filter-search-input'); if (!inp) return;
    var n = sel.length;
    inp.placeholder = !n ? 'All (' + items.length + ') — type to search'
        : (n === 1 ? ((items.filter(function (i) { return i.id === sel[0]; })[0] || {}).label || '1 selected') : n + ' selected');
    host.classList.toggle('sd-pf-on', n > 0);
}
function sdBuildPills() {
    var d = _sd.data || {};
    var strategies = (d.strategies || []).map(function (s) { return { id: s.id, label: s.display_name || s.code, searchText: s.code }; });
    var books = (d.books || []).map(function (b) {
        var s = d.stratById ? d.stratById[b.strategy_id] : null;
        return { id: b.id, label: b.display_name, searchText: s ? (s.display_name + ' ' + s.code) : '' };
    });
    var dirs = [{ id: 'long', label: 'Long' }, { id: 'short', label: 'Short' }];
    function changed() { _sdUi.closedDay = null; sdSave(); sdMarkViewDirty(); sdRenderDashboard(); }
    _sd.pills.strategy = sdPill('sd-pf-strategy', 'Strategy', strategies, _sdUi.filters.strategies, changed);
    _sd.pills.books = sdPill('sd-pf-books', 'Books', books, _sdUi.filters.books, changed);
    _sd.pills.direction = sdPill('sd-pf-direction', 'Direction', dirs, _sdUi.filters.direction, changed);
}
function sdSyncFilterBar() {
    document.querySelectorAll('#sd-mode span').forEach(function (s) { s.classList.toggle('on', s.dataset.v === _sdUi.mode); });
    document.querySelectorAll('#sd-range span').forEach(function (s) { s.classList.toggle('on', s.dataset.v === _sdUi.range); });
    var o = document.getElementById('sd-others');
    if (o) { o.textContent = (_sdUi.range === 'FY' ? 'FY' : (_sdUi.range === 'custom' ? sdRangeLabel() : 'Others')); o.classList.toggle('on', _sdUi.range === 'FY' || _sdUi.range === 'custom'); }
    // the book list follows the mode: rebuild the pills when the data changed underneath
    var d = _sd.data || {};
    var sig = (d.books || []).map(function (b) { return b.id; }).join(',') + '|' + (d.strategies || []).map(function (s) { return s.id; }).join(',');
    if (_sd.pillSig !== sig) { _sd.pillSig = sig; sdBuildPills(); }
}

// ── saved views: the app's shared view manager (plan §7, Q5) ───────────────
function sdBuildViews() {
    var el = document.getElementById('sd-views'); if (!el) return;
    el.innerHTML = '<div class="tr-view-tabs-container" id="sd-view-tabs"></div>'
        + '<div class="tr-view-tabs-actions">'
        + '<div style="position:relative"><button class="tr-vta-btn" id="sd-more-btn" title="Every saved view">▾ Saved views</button>'
        + '<div class="tr-more-dropdown" id="sd-more-dropdown" style="display:none"><div id="sd-more-list"></div></div></div>'
        + '<button class="tr-vta-btn" id="sd-update-btn" title="Save the current filters into the selected view" disabled>↻ Save</button>'
        + '<button class="tr-vta-btn" id="sd-saveas-btn" title="Save the current filters as a new view">+ Save as</button>'
        + '<div class="tr-save-prompt" id="sd-save-prompt"><input type="text" id="sd-save-name" placeholder="View name…">'
        + '<button class="tr-vta-btn" id="sd-save-ok" style="background:#667eea;color:#fff;border-color:#667eea">✓</button>'
        + '<button class="tr-vta-btn" id="sd-save-cancel">✕</button></div>'
        + '<span class="sd-dirty" id="sd-dirty" title="Filters changed since the view was saved" style="display:none">● unsaved</span>'
        + '</div>';
    if (typeof wmsViewManager !== 'function') return;
    _sd.vm = wmsViewManager({
        module: 'scalp', label: 'Scalp',
        ids: { viewTabs: 'sd-view-tabs', moreList: 'sd-more-list', moreDropdown: 'sd-more-dropdown', updateBtn: 'sd-update-btn' },
        getPills: function () {
            return [_sd.pills.strategy, _sd.pills.books, _sd.pills.direction].filter(Boolean).map(function (p) { return { pill: p, type: 'scalp' }; });
        },
        getFilters: function () {
            return { mode: _sdUi.mode, range: _sdUi.range, custom: _sdUi.custom,
                     strategies: _sdUi.filters.strategies.slice(), books: _sdUi.filters.books.slice(),
                     direction: _sdUi.filters.direction.slice(), hidden: { c6: !!_sdUi.collapsed.c6, c7: !!_sdUi.collapsed.c7 } };
        },
        applyFilters: function (f) {
            f = f || {};
            var modeChanged = f.mode && f.mode !== _sdUi.mode;
            if (f.mode) _sdUi.mode = f.mode;
            _sdUi.range = f.range || 'All'; _sdUi.custom = f.custom || null;
            ['strategies', 'books', 'direction'].forEach(function (k) {
                _sdUi.filters[k].length = 0; Array.prototype.push.apply(_sdUi.filters[k], f[k] || []);
            });
            if (f.hidden) { _sdUi.collapsed.c6 = !!f.hidden.c6; _sdUi.collapsed.c7 = !!f.hidden.c7; }
            _sd.pendingModeReload = modeChanged;
            Object.keys(_sd.pills).forEach(function (k) { var p = _sd.pills[k]; if (p && p.syncStates) p.syncStates(); });
            sdSave();
        },
        onRefresh: async function () {
            if (_sd.pendingModeReload) { _sd.pendingModeReload = false; await sdLoad(); sdRenderStatus(); _sd.pillSig = null; }
            Object.keys(_sd.pills).forEach(function (k) { var p = _sd.pills[k]; if (p && p._sdSum) p._sdSum(); });
            sdClearDirty(); sdRenderDashboard();
        },
        onSaveComplete: function () { sdClearDirty(); document.getElementById('sd-save-prompt').classList.remove('show'); },
        onUpdateComplete: function () { sdClearDirty(); }
    });
    var more = document.getElementById('sd-more-dropdown');
    document.getElementById('sd-more-btn').addEventListener('click', function (e) {
        e.stopPropagation(); if (_sd.vm.renderMoreDropdown) _sd.vm.renderMoreDropdown();
        more.style.display = more.style.display === 'none' ? '' : 'none';
    });
    document.addEventListener('click', function () { if (more) more.style.display = 'none'; });
    document.getElementById('sd-update-btn').addEventListener('click', function () { _sd.vm.updateCurrentView(); });
    var prompt = document.getElementById('sd-save-prompt');
    document.getElementById('sd-saveas-btn').addEventListener('click', function () { prompt.classList.add('show'); document.getElementById('sd-save-name').focus(); });
    document.getElementById('sd-save-cancel').addEventListener('click', function () { prompt.classList.remove('show'); });
    function doSave() { var n = (document.getElementById('sd-save-name').value || '').trim(); if (!n) return; _sd.vm.saveCurrentView(n); }
    document.getElementById('sd-save-ok').addEventListener('click', doSave);
    document.getElementById('sd-save-name').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSave(); if (e.key === 'Escape') prompt.classList.remove('show'); });
    _sd.vm.loadViews().then(function () { _sd.vmReady = true; sdClearDirty(); }).catch(function (e) { console.warn('[scalp-dash] views', e); });
}
function sdMarkViewDirty() { var d = document.getElementById('sd-dirty'); if (d && _sd.vm && _sd.vm.activeViewId) d.style.display = ''; }
function sdClearDirty() { var d = document.getElementById('sd-dirty'); if (d) d.style.display = 'none'; }

// ── C. tiles (plan §5 C) ───────────────────────────────────────────────────
function sdRenderTiles() {
    var el = document.getElementById('sd-tiles'); var d = _sd.data; if (!el || !d) return;
    var rg = sdRange(); var rungs = sdFiltered();
    var real = ScalpCalc.realised(rungs, rg, d.booksById);
    var ob = ScalpCalc.openBook(sdOpenShown(), sdLtp(), d.lastClose, d.booksById);   // open rungs in the view (never the range)
    var series = ScalpCalc.mtmSeries(rungs, d.closes, sdLtp(), d.booksById);
    var dd = ScalpCalc.worstDrawdown(series, rg);
    var deep = ScalpCalc.deepestLoss(series, rg);
    var pk = ScalpCalc.peakExposure(rungs, rg, d.booksById);
    var avgM = ScalpCalc.averageMargin(rungs, rg, d.booksById);
    var first = rungs.reduce(function (m, r) { var t = r.entry_at ? new Date(r.entry_at).getTime() : null; return t && (!m || t < m) ? t : m; }, null);
    var rom = ScalpCalc.returnOnMargin(real.net, avgM, rg, first);
    var spark = ScalpCalc.dailyRealised(rungs, rg, d.booksById);
    var cum = 0; var sp = spark.map(function (x) { cum += x.net; return cum; });
    var priced = ob.priced ? '' : ' · some at last close';
    var tiles = [
        { cls: 'net', l: 'Net MTM', tip: 'Your P&L now: Realised P&L in the range + Unrealised on the open rungs of the books in this view, at the live price (last close when the market is shut).',
          v: sdMoney(real.net + ob.unrealised), s: 'realised ' + sdAmt(real.net) + '<br>+ unrealised ' + sdAmt(ob.unrealised), two: true },
        { cls: 'perf', l: 'Realised P&amp;L', tip: 'Closed rungs in the range after their booked charges (Q3). Gross − charges.',
          v: sdMoney(real.net), s: 'gross ' + sdAmt(real.gross) + ' · chg ' + sdAmt(real.charges), spark: sp },
        { cls: 'open', l: 'Unrealised', tip: 'Open rungs of the books in this view, at the live price. Follows Strategy / Books / Direction, never the time range.',
          v: sdMoney(ob.unrealised), s: (ob.rungs ? 'worst rung ' + sdAmt(ob.worst) : 'flat') + priced },
        { cls: 'perf', l: 'Worst drawdown', tip: 'Largest fall of the daily marked-to-market P&L from an earlier peak, in the range.',
          v: dd.amount ? sdMoney(-dd.amount) : '-', s: dd.amount ? ('from ' + sdD(dd.from) + ' · ' + (dd.recovered ? 'recovered' : 'not recovered')) : 'none in the range' },
        { cls: 'perf', l: 'Peak exposure', tip: 'Largest combined exposure held at one moment plus the deepest net marked-to-market loss, in the range. The two can fall on different days.',
          v: sdAmt(pk.exposure + Math.abs(deep.amount)), s: 'exp ' + sdAmt(pk.exposure) + (pk.at ? ' ' + sdD(ScalpCalc.istDate(pk.at)) : '') + ' · MTM ' + sdAmt(deep.amount) + (deep.date ? ' ' + sdD(deep.date) : '') + ' · m ' + sdAmt(pk.margin) },
        { cls: 'perf', l: 'Return on margin', tip: 'Realised P&L ÷ time-weighted average margin in use; annualised × 365 ÷ days. Margin = exposure × the account’s margin rate (Q4).',
          v: rom.pct == null ? '-' : '<span class="' + sdAmtCls(rom.pct) + '">' + sdPct(rom.pct) + '</span>', s: (rom.annualised == null ? '' : 'annualised ' + sdPct(rom.annualised, 0)) + (pk.exposure ? ' · ' + sdPct(real.net / pk.exposure * 100) + ' of peak exp' : '') },
        { cls: 'open', l: 'Open inventory', tip: 'Open rungs of the books in this view (this mode). Follows Strategy / Books / Direction, never the time range.',
          v: ob.rungs + ' · ' + ob.lots + ' lot' + (ob.lots === 1 ? '' : 's'), s: 'exp ' + sdAmt(ob.exposure) + ' · m ' + sdAmt(ob.margin) }
    ];
    el.innerHTML = tiles.map(function (t) {
        return '<div class="sd-tile ' + t.cls + '"><div class="sd-tl">' + t.l + ' <span class="sd-i" title="' + sdEsc(t.tip) + '">ⓘ</span></div>'
            + '<div class="sd-tv">' + t.v + '</div><div class="sd-ts' + (t.two ? ' two' : '') + '" title="' + sdEsc(String(t.s).replace(/<[^>]+>/g, '')) + '">' + t.s + '</div>'
            + (t.spark ? sdSpark(t.spark) : '') + '</div>';
    }).join('');
}
function sdSpark(vals) {
    if (!vals || vals.length < 2) return '';
    var mn = Math.min.apply(null, vals.concat([0])), mx = Math.max.apply(null, vals.concat([0])); var span = (mx - mn) || 1;
    var pts = vals.map(function (v, i) { return (i / (vals.length - 1) * 100).toFixed(1) + ',' + (15 - (v - mn) / span * 14).toFixed(1); }).join(' ');
    var up = vals[vals.length - 1] >= 0;
    return '<svg class="sd-spark" viewBox="0 0 100 16" preserveAspectRatio="none"><polyline fill="none" stroke="' + (up ? '#059669' : '#dc2626') + '" stroke-width="1.6" points="' + pts + '"/></svg>';
}

// ── collapsible chart cards (plan §5 D "Collapsible") ──────────────────────
function sdCardHead(key, title, sub, extra) {
    var c = !!_sdUi.collapsed[key];
    return '<div class="sd-ch"><span class="sd-tog" data-key="' + key + '">' + (c ? '▸' : '▾') + '</span><b>' + title + '</b>'
        + (sub ? '<small>' + sub + '</small>' : '') + '<span class="sd-sp"></span>' + (extra || '') + '</div>';
}
function sdWireToggles(scope) {
    // The whole card header toggles (not just the small arrow); clicks on pickers / buttons inside it don't.
    (scope || document).querySelectorAll('.sd-tog').forEach(function (t) {
        var head = t.closest('.sd-ch') || t;
        if (head.dataset.wired) return; head.dataset.wired = '1';
        head.style.cursor = 'pointer';
        head.addEventListener('click', function (ev) {
            if (ev.target.closest('.sd-pf, button, input, select, a, .sd-seg')) return;
            var k = t.dataset.key; _sdUi.collapsed[k] = !_sdUi.collapsed[k]; sdSave();
            if (k === 'c6' || k === 'c7') sdMarkViewDirty();
            sdRenderDashboard();
        });
    });
}

/** A per-card book picker (C1, C2, C4): the app pill filter, summary only. */
function sdCardBooks(hostId, books, sel, onChange) {
    var items = books.map(function (b) { return { id: b.id, label: b.display_name }; });
    return sdPill(hostId, 'Books', items, sel, onChange);
}
function sdBooksInView() {
    var d = _sd.data || {}; var f = _sdUi.filters;
    return (d.books || []).filter(function (b) {
        if (f.books.length && f.books.indexOf(b.id) < 0) return false;
        if (f.strategies.length && f.strategies.indexOf(b.strategy_id) < 0) return false;
        return true;
    });
}

// ── C1 cumulative P&L (plan §5 D) ──────────────────────────────────────────
function sdRenderC1() {
    var el = document.getElementById('sd-c1'); var d = _sd.data; if (!el || !d) return;
    var books = sdBooksInView();
    _sdUi.c1Books = (_sdUi.c1Books || []).filter(function (id) { return books.some(function (b) { return b.id === id; }); });
    var gran = '<span class="sd-seg sd-seg-s" id="sd-c1gran">' + ['day', 'week', 'month'].map(function (g) {
        return '<span data-v="' + g + '" class="' + (_sdUi.c1Gran === g ? 'on' : '') + '">' + g.charAt(0).toUpperCase() + g.slice(1) + '</span>';
    }).join('') + '</span>';
    el.innerHTML = sdCardHead('c1', 'Cumulative P&amp;L', 'realised (line) · marked-to-market (dashed) · drawdown shaded · ' + sdUnitCaption(),
        '<span class="sd-pf sd-pf-s" id="sd-c1books"></span>' + gran)
        + (_sdUi.collapsed.c1 ? '' : '<div class="sd-chart" id="sd-c1chart"></div>');
    sdWireToggles(el);
    if (_sdUi.collapsed.c1) return;
    sdCardBooks('sd-c1books', books, _sdUi.c1Books, function () { sdSave(); sdRenderC1(); });
    el.querySelectorAll('#sd-c1gran span').forEach(function (s) { s.addEventListener('click', function () { _sdUi.c1Gran = s.dataset.v; sdSave(); sdRenderC1(); }); });
    var rungs = sdFiltered();
    if (_sdUi.c1Books.length) rungs = rungs.filter(function (r) { return _sdUi.c1Books.indexOf(r.book_id) >= 0; });
    var series = ScalpCalc.mtmSeries(rungs, d.closes, sdLtp(), d.booksById);
    var rg = sdRange();
    series = series.filter(function (p) { return rg.from == null || ScalpCalc.istDayStart(p.date) + 86399999 >= rg.from; });
    series = sdGroup(series, _sdUi.c1Gran);
    document.getElementById('sd-c1chart').innerHTML = sdLineChart(series);
}
function sdGroup(series, gran) {
    if (gran === 'day') return series;
    var by = {}, order = [];
    series.forEach(function (p) {
        var k = gran === 'month' ? p.date.slice(0, 7) : sdWeekKey(p.date);
        if (!by[k]) order.push(k);
        by[k] = Object.assign({}, p, { label: gran === 'month' ? SD_MON[Number(p.date.slice(5, 7)) - 1] + '-' + p.date.slice(2, 4) : 'w/e ' + sdD(p.date) });
    });
    return order.map(function (k) { return by[k]; });
}
function sdWeekKey(date) { var t = new Date(date + 'T00:00:00Z'); var day = (t.getUTCDay() + 6) % 7; return new Date(t.getTime() - day * 86400000).toISOString().slice(0, 10); }
function sdLineChart(series) {
    if (!series.length) return '<div class="sd-empty">No rungs in the range.</div>';
    var W = 900, H = 190, L = 56, R = 28, T = 10, B = 24;
    var vals = []; series.forEach(function (p) { vals.push(p.realised, p.mtm); });
    var mn = Math.min.apply(null, vals.concat([0])), mx = Math.max.apply(null, vals.concat([0])); var span = (mx - mn) || 1;
    function x(i) { return L + (series.length === 1 ? (W - L - R) / 2 : i / (series.length - 1) * (W - L - R)); }
    function y(v) { return T + (mx - v) / span * (H - T - B); }
    var peak = -Infinity, dd = '', ddTop = [], ddBot = [];
    series.forEach(function (p, i) { peak = Math.max(peak, p.mtm); ddTop.push(x(i).toFixed(1) + ',' + y(peak).toFixed(1)); ddBot.unshift(x(i).toFixed(1) + ',' + y(p.mtm).toFixed(1)); });
    dd = '<polygon points="' + ddTop.concat(ddBot).join(' ') + '" fill="#fee2e2" opacity=".7"/>';
    var line = series.map(function (p, i) { return x(i).toFixed(1) + ',' + y(p.realised).toFixed(1); }).join(' ');
    var mtm = series.map(function (p, i) { return x(i).toFixed(1) + ',' + y(p.mtm).toFixed(1); }).join(' ');
    var grid = '', ticks = 4;
    for (var k = 0; k <= ticks; k++) {
        var v = mn + span * k / ticks;
        grid += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(v).toFixed(1) + '" y2="' + y(v).toFixed(1) + '" stroke="#eef2f6"/>'
            + '<text x="' + (L - 6) + '" y="' + (y(v) + 3).toFixed(1) + '" text-anchor="end" class="sd-ax">' + sdEsc(String(sdAmt(v)).replace(/<[^>]+>/g, '')) + '</text>';
    }
    grid += '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(0).toFixed(1) + '" y2="' + y(0).toFixed(1) + '" stroke="#94a3b8" stroke-dasharray="2 3"/>';
    var step = Math.max(1, Math.ceil(series.length / 8)), labels = '';
    series.forEach(function (p, i) { if (i % step === 0 || i === series.length - 1) labels += '<text x="' + x(i).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" class="sd-ax">' + sdEsc(p.label || sdD(p.date)) + '</text>'; });
    var hover = series.map(function (p, i) {
        var tip = (p.label || sdD(p.date)) + '\nRealised ' + String(sdAmt(p.realised)).replace(/<[^>]+>/g, '') + '\nMarked-to-market ' + String(sdAmt(p.mtm)).replace(/<[^>]+>/g, '');
        return '<circle cx="' + x(i).toFixed(1) + '" cy="' + y(p.mtm).toFixed(1) + '" r="5" fill="transparent"><title>' + sdEsc(tip) + '</title></circle>'
            + '<circle cx="' + x(i).toFixed(1) + '" cy="' + y(p.realised).toFixed(1) + '" r="2.4" fill="#059669"><title>' + sdEsc(tip) + '</title></circle>';
    }).join('');
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" class="sd-svg">' + grid + dd
        + '<polyline points="' + line + '" fill="none" stroke="#059669" stroke-width="2"/>'
        + '<polyline points="' + mtm + '" fill="none" stroke="#1d4ed8" stroke-width="1.5" stroke-dasharray="4 3"/>' + labels + hover + '</svg>';
}

// ── C4 snapshot cards, one per strategy (plan §5 D "C4 cards in detail") ───
function sdRenderC4() {
    var el = document.getElementById('sd-c4'); var d = _sd.data; if (!el || !d) return;
    var strategies = sdVisibleStrategies();
    if (!strategies.length) { el.innerHTML = '<div class="sd-card"><div class="sd-empty">No strategies in this view.</div></div>'; return; }
    var rg = sdRange(); var ltp = sdLtp(); var now = Date.now();
    el.innerHTML = strategies.map(function (s) {
        var key = 'c4:' + s.id;
        var allBooks = (d.books || []).filter(function (b) { return b.strategy_id === s.id && (!b.hidden || (d.rungs || []).some(function (r) { return r.book_id === b.id && ScalpCalc.isOpen(r); })); });
        var pick = (_sdUi.c4Books[s.id] || []).filter(function (id) { return allBooks.some(function (b) { return b.id === id; }); });
        var books = pick.length ? allBooks.filter(function (b) { return pick.indexOf(b.id) >= 0; }) : allBooks;
        var g = ScalpCalc.gridSnapshot(s, books, d.rungs, ltp, d.lastClose);
        var bk0 = books[0] || {}; var ct = bk0.contract || {};
        var rd = ScalpCalc.rollDay(ct.expiry, s.params && s.params.roll_days_before, ct.open_days);
        var amber = ScalpCalc.rollSoon(rd, now);
        var real = ScalpCalc.realised(d.rungs.filter(function (r) { return books.some(function (b) { return b.id === r.book_id; }); }), rg, d.booksById);
        var exch = ct.exchange || sdExch(ct.symbol);
        var price = ct.symbol ? ScalpCalc.priceOf(ct.symbol, ltp, d.lastClose) : { price: 0 };
        var head = '<div class="sd-ch"><span class="sd-tog" data-key="' + key + '">' + (_sdUi.collapsed[key] ? '▸' : '▾') + '</span>'
            + '<b>' + sdEsc(s.display_name || s.code) + '</b>'
            + '<span class="sd-flag ' + (s.enabled ? 'on' : '') + '">' + (s.enabled ? 'Enabled' : 'Disabled') + '</span>'
            + (ct.expiry ? '<span class="sd-exp ' + (amber ? 'amber' : '') + '" title="Roll day ' + sdD(rd) + '">exp ' + sdD(ct.expiry) + '</span>' : '')
            + '<span class="sd-flag">' + _sdUi.mode + '</span><span class="sd-sp"></span>'
            + (allBooks.length > 1 ? '<span class="sd-pf sd-pf-s" id="sd-c4b-' + s.id + '"></span>' : '') + '</div>';
        if (_sdUi.collapsed[key]) return '<div class="sd-card sd-c4">' + head + '</div>';
        var left = g.rungsLeft;
        var pct = g.lotCap ? Math.min(100, g.lotsUsed / g.lotCap * 100) : 0;
        var capTxt = g.capPrice != null ? sdPx(g.capPrice, exch) : (left === 0 ? '— (cap reached)' : '— (buys blocked)');
        var rows = [
            ['Lots used', '<b>' + g.lotsUsed + ' of ' + g.lotCap + '</b> · ' + (left === 0 ? '<span class="sd-tag-amber">0 left</span>' : '<b>' + left + ' left</b>')],
            ['<div class="sd-lotbar"><i style="width:' + pct.toFixed(0) + '%"></i></div>', null],
            ['Cap reached at', capTxt],
            ['Exp · margin now', sdAmt(g.exposureNow) + ' / ' + sdAmt(g.marginNow)],
            ['Exp · margin @ cap', '<b>' + sdAmt(g.exposureCap) + ' / ' + sdAmt(g.marginCap) + '</b>'],
        ];
        var net = real.net + g.unrealised;
        var netRow = '<tr class="sd-tot"><td>Net P&amp;L<br><small>realised + unrealised</small></td><td class="r">' + sdMoney(real.net) + ' + ' + sdMoney(g.unrealised) + ' = <b>' + sdMoney(net) + '</b></td></tr>';
        return '<div class="sd-card sd-c4">' + head + '<div class="sd-snap">' + sdGridSvg(s, g, price.price, exch)
            + '<table class="sd-kv sd-c4t">' + rows.map(function (r) { return r[1] == null ? '<tr><td colspan="2">' + r[0] + '</td></tr>' : '<tr><td>' + r[0] + '</td><td class="r">' + r[1] + '</td></tr>'; }).join('') + netRow + '</table></div></div>';
    }).join('');
    sdWireToggles(el);
    strategies.forEach(function (s) {
        var host = document.getElementById('sd-c4b-' + s.id); if (!host) return;
        var allBooks = (d.books || []).filter(function (b) { return b.strategy_id === s.id; });
        _sdUi.c4Books[s.id] = _sdUi.c4Books[s.id] || [];
        sdCardBooks('sd-c4b-' + s.id, allBooks, _sdUi.c4Books[s.id], function () { sdSave(); sdRenderC4(); });
    });
}
/** The grid picture, as plan mock-up 1 (C4): a label gutter on the left (top, target, LTP, next, cap, floor),
 *  band edges dashed amber (a far edge drawn at the frame with a break mark), each open rung entry ● ┃ to target,
 *  ○ the levels still left to the cap, an interval bracket, and a legend line. Long book shown; short is the mirror. */
function sdGridSvg(s, g, live, exch) {
    var sp = s.params || {}; var lo = Number(sp.band_lower), hi = Number(sp.band_upper);
    var step = Number(sp.entry_interval) || 0, tstep = Number(sp.target_interval) || 0;
    var long = String(sp.direction || 'long').toLowerCase() !== 'short';
    // levels still left to the cap (hollow circles), from the next buy, inside the band
    var leftLv = [];
    for (var k = 0; g.nextBuy && step && k < g.rungsLeft; k++) {
        var lv = long ? g.nextBuy - k * step : g.nextBuy + k * step;
        if (long ? (lo > 0 && lv < lo) : (hi > 0 && lv > hi)) break;
        leftLv.push(lv);
    }
    var tops = g.open.map(function (o) { return o.target; });
    var core = [live, g.nextBuy, g.capPrice].concat(leftLv).filter(function (v) { return v > 0; });
    g.open.forEach(function (o) { core.push(o.entry, o.target); });
    if (!core.length) core = [lo, hi].filter(function (v) { return v > 0; });
    if (!core.length) return '<svg class="sd-grid"></svg>';
    var cmn = Math.min.apply(null, core), cmx = Math.max.apply(null, core); var cspan = (cmx - cmn) || cmx * 0.01;
    var nearLo = lo > 0 && lo >= cmn - cspan * 0.6, nearHi = hi > 0 && hi <= cmx + cspan * 0.6;
    var pts = core.concat(nearLo ? [lo] : []).concat(nearHi ? [hi] : []);
    var mn = Math.min.apply(null, pts), mx = Math.max.apply(null, pts); var pad = (mx - mn) * 0.08 || 1; mn -= pad; mx += pad;
    var W = 300, X0 = 80, X1 = 295, T = 12, Bt = 165, H = 186;
    // a far band edge sits on the frame edge; the plotted range runs between the break marks
    var yTop = hi > 0 && !nearHi ? T + 14 : T, yBot = lo > 0 && !nearLo ? Bt - 14 : Bt;
    function y(v) { return yTop + (mx - v) / (mx - mn) * (yBot - yTop); }
    var out = '<rect x="' + X0 + '" y="' + T + '" width="' + (X1 - X0) + '" height="' + (Bt - T) + '" fill="#f8fafc"/>';
    var labels = [];   // [y, text, colour, bold]
    function hline(yy, col, dash, w) { return '<line x1="' + X0 + '" x2="' + X1 + '" y1="' + yy.toFixed(1) + '" y2="' + yy.toFixed(1) + '" stroke="' + col + '"' + (dash ? ' stroke-dasharray="' + dash + '"' : '') + (w ? ' stroke-width="' + w + '"' : '') + '/>'; }
    function brk(yy) { return '<path d="M' + X0 + ',' + yy + ' l6,-3 6,6 6,-6 6,3" fill="none" stroke="#94a3b8"/>'; }
    if (hi > 0) { var yh = nearHi ? y(hi) : T; out += hline(yh, '#b45309', '4 2') + (nearHi ? '' : brk(T + 7)); labels.push([yh, 'top ' + sdPx(hi, exch), '#b45309']); }
    if (lo > 0) {
        var yl = nearLo ? y(lo) : Bt;
        if (nearLo && yl < Bt) out += '<rect x="' + X0 + '" y="' + yl.toFixed(1) + '" width="' + (X1 - X0) + '" height="' + (Bt - yl).toFixed(1) + '" fill="#f1f5f9"/>';
        out += hline(yl, '#b45309', '4 2') + (nearLo ? '' : brk(Bt - 7)); labels.push([yl, 'floor ' + sdPx(lo, exch), '#b45309']);
    }
    var outside = live > 0 && ((lo > 0 && live < lo) || (hi > 0 && live > hi));
    if (live > 0) { out += hline(y(live), outside ? '#dc2626' : '#1d4ed8', null, outside ? 2 : 1.5); labels.push([y(live), 'LTP ' + sdPx(live, exch), outside ? '#dc2626' : '#1d4ed8', outside]); }
    if (g.nextBuy) { out += hline(y(g.nextBuy), '#1d4ed8', '3 3'); labels.push([y(g.nextBuy), 'next ' + sdPx(g.nextBuy, exch), '#1d4ed8']); }
    if (g.capPrice && leftLv.length > 1) { out += hline(y(g.capPrice), '#64748b', '1 2'); labels.push([y(g.capPrice), 'cap ' + sdPx(g.capPrice, exch), '#64748b']); }
    if (tops.length) { var tnext = long ? Math.min.apply(null, tops) : Math.max.apply(null, tops); labels.push([y(tnext), 'next tgt ' + sdPx(tnext, exch), '#059669']); }   // the next take-profit to fill (nearest the price)
    if (outside && (long ? live < lo : live > hi)) out += '<text x="' + (X1 - 3) + '" y="' + (long ? Bt - 3 : T + 9).toFixed(1) + '" text-anchor="end" font-size="8" fill="#94a3b8">' + (long ? 'below' : 'above') + ' band — no buys</text>';
    // open rungs (highest entry first) then the levels left, left to right
    var opens = g.open.slice().sort(function (a, b) { return long ? b.entry - a.entry : a.entry - b.entry; });
    var nPts = opens.length + leftLv.length; var dx = Math.min(17, (X1 - X0 - 90) / Math.max(1, nPts));
    opens.forEach(function (o, i) {
        var xx = X0 + 25 + i * dx;
        var col = o.tp === 'amber' ? '#f59e0b' : (o.tp === 'red' ? '#dc2626' : '#059669');
        var ya = Math.min(y(o.entry), y(o.target)), yb = Math.max(y(o.entry), y(o.target));
        var tip = 'Rung #' + (o.rung_no || '?') + ' · ' + o.lots + ' lot' + (o.lots === 1 ? '' : 's') + '\nEntry ' + sdPx(o.entry, exch) + '\nTarget ' + sdPx(o.target, exch)
            + '\nTake-profit: ' + (o.tp === 'amber' ? 'parked (price range)' : o.tp === 'red' ? 'unprotected' : 'resting');
        // one hover group per rung, with a wide invisible hit area so the tooltip is easy to reach
        out += '<g class="sd-rung"><title>' + sdEsc(tip) + '</title>'
            + '<rect x="' + (xx - 6) + '" y="' + (ya - 5).toFixed(1) + '" width="12" height="' + (yb - ya + 10).toFixed(1) + '" fill="transparent"/>'
            + '<line x1="' + xx + '" x2="' + xx + '" y1="' + y(o.entry).toFixed(1) + '" y2="' + y(o.target).toFixed(1) + '" stroke="' + col + '" stroke-width="3" stroke-linecap="round"/>'
            + '<circle cx="' + xx + '" cy="' + y(o.entry).toFixed(1) + '" r="2.6" fill="#1a202c"/></g>';
    });
    leftLv.forEach(function (lv, j) {
        var xx = X0 + 25 + (opens.length + j) * dx;
        out += '<circle cx="' + xx + '" cy="' + y(lv).toFixed(1) + '" r="2.6" fill="#fff" stroke="#64748b"><title>level left ' + sdPx(lv, exch) + '</title></circle>';
    });
    // interval bracket: between the two lowest open entries, else the next buy and the level after it
    var ents = opens.map(function (o) { return o.entry; }).sort(function (a, b) { return a - b; });
    var b1 = null, b2 = null;
    if (ents.length >= 2) { b1 = ents[0]; b2 = ents[1]; } else if (g.nextBuy && step) { b1 = g.nextBuy; b2 = g.nextBuy + step; }
    if (b1 != null && step) {
        var ya = y(b2), yb = y(b1), bx = 230;
        out += '<g stroke="#64748b"><line x1="' + bx + '" x2="' + bx + '" y1="' + ya.toFixed(1) + '" y2="' + yb.toFixed(1) + '"/><line x1="' + (bx - 4) + '" x2="' + (bx + 4) + '" y1="' + ya.toFixed(1) + '" y2="' + ya.toFixed(1) + '"/><line x1="' + (bx - 4) + '" x2="' + (bx + 4) + '" y1="' + yb.toFixed(1) + '" y2="' + yb.toFixed(1) + '"/></g>'
            + '<text x="237" y="' + ((ya + yb) / 2 - 1).toFixed(1) + '" font-size="8.5" fill="#334155">entry ₹' + sdPx(step, exch) + '</text>'
            + '<text x="237" y="' + ((ya + yb) / 2 + 9).toFixed(1) + '" font-size="8.5" fill="#334155">target ₹' + sdPx(tstep, exch) + '</text>';
    }
    // left labels, spread so they never overlap (10 px apart), kept inside the frame
    labels.sort(function (a, b) { return a[0] - b[0]; });
    var lastY = -99; labels.forEach(function (l) { l[4] = Math.max(l[0] + 3, lastY + 10); lastY = l[4]; });
    var over = lastY - (H - 14); if (over > 0) labels.forEach(function (l) { l[4] -= over; });   // whole stack moves up if it runs past the legend
    out += '<g font-size="8.5" text-anchor="end">' + labels.map(function (l) { return '<text x="76" y="' + l[4].toFixed(1) + '" fill="' + l[2] + '"' + (l[3] ? ' font-weight="700"' : '') + '>' + l[1] + '</text>'; }).join('') + '</g>';
    out += '<text x="' + (X1 - 1) + '" y="' + (H - 5) + '" text-anchor="end" font-size="8" fill="#94a3b8">● open rung ┃ to target' + (leftLv.length ? ' · ○ rungs left to the cap' : '') + ' · dashed amber = band</text>';
    return '<svg class="sd-grid" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">' + out + '</svg>';
}

// ── C2 daily realised P&L (plan §5 D) ──────────────────────────────────────
function sdRenderC2() {
    var el = document.getElementById('sd-c2'); var d = _sd.data; if (!el || !d) return;
    var books = sdBooksInView();
    _sdUi.c2Books = (_sdUi.c2Books || []).filter(function (id) { return books.some(function (b) { return b.id === id; }); });
    el.innerHTML = sdCardHead('c2', 'Daily realised P&amp;L', 'bars = net after charges · dots = closed rungs · click a bar to see that day’s closed rungs',
        '<span class="sd-pf sd-pf-s" id="sd-c2books"></span>') + (_sdUi.collapsed.c2 ? '' : '<div class="sd-chart" id="sd-c2chart"></div>');
    sdWireToggles(el);
    if (_sdUi.collapsed.c2) return;
    sdCardBooks('sd-c2books', books, _sdUi.c2Books, function () { sdSave(); sdRenderC2(); });
    var rungs = sdFiltered();
    if (_sdUi.c2Books.length) rungs = rungs.filter(function (r) { return _sdUi.c2Books.indexOf(r.book_id) >= 0; });
    var days = ScalpCalc.dailyRealised(rungs, sdRange(), d.booksById);
    var host = document.getElementById('sd-c2chart');
    if (!days.length) { host.innerHTML = '<div class="sd-empty">No closed rungs in the range.</div>'; return; }
    var W = 900, H = 160, L = 56, R = 12, T = 10, B = 24;
    var vals = [0]; days.forEach(function (x) { vals.push(x.net); x.rungs.forEach(function (r) { vals.push(r.net); }); });
    var mn = Math.min.apply(null, vals), mx = Math.max.apply(null, vals), span = (mx - mn) || 1;
    function y(v) { return T + (mx - v) / span * (H - T - B); }
    var bw = Math.min(40, (W - L - R) / days.length * 0.7);
    var out = '<line x1="' + L + '" x2="' + (W - R) + '" y1="' + y(0).toFixed(1) + '" y2="' + y(0).toFixed(1) + '" stroke="#94a3b8"/>';
    [mn, (mn + mx) / 2, mx].forEach(function (v) { out += '<text x="' + (L - 6) + '" y="' + (y(v) + 3).toFixed(1) + '" text-anchor="end" class="sd-ax">' + sdEsc(String(sdAmt(v)).replace(/<[^>]+>/g, '')) + '</text>'; });
    days.forEach(function (x, i) {
        var cx = L + (i + 0.5) * (W - L - R) / days.length;
        var top = Math.min(y(0), y(x.net)), h = Math.abs(y(0) - y(x.net));
        var tip = sdD(x.date) + ': ' + String(sdAmt(x.net)).replace(/<[^>]+>/g, '') + ' net · ' + x.rungs.length + ' rung' + (x.rungs.length > 1 ? 's' : '');
        out += '<rect class="sd-bar" data-day="' + x.date + '" x="' + (cx - bw / 2).toFixed(1) + '" y="' + top.toFixed(1) + '" width="' + bw.toFixed(1) + '" height="' + Math.max(1, h).toFixed(1) + '" fill="' + (x.net >= 0 ? '#86efac' : '#fca5a5') + '" stroke="' + (_sdUi.closedDay === x.date ? '#1e3a8a' : 'none') + '"><title>' + sdEsc(tip) + '</title></rect>';
        x.rungs.forEach(function (r, k) { out += '<circle cx="' + (cx + (k - (x.rungs.length - 1) / 2) * 5).toFixed(1) + '" cy="' + y(r.net).toFixed(1) + '" r="2.2" fill="' + (r.net >= 0 ? '#059669' : '#dc2626') + '"/>'; });
        if (days.length <= 31 || i % Math.ceil(days.length / 12) === 0) out += '<text x="' + cx.toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" class="sd-ax">' + sdD(x.date) + '</text>';
    });
    host.innerHTML = '<svg viewBox="0 0 ' + W + ' ' + H + '" class="sd-svg">' + out + '</svg>';
    host.querySelectorAll('.sd-bar').forEach(function (b) {
        b.addEventListener('click', function () {
            _sdUi.closedDay = (_sdUi.closedDay === b.dataset.day) ? null : b.dataset.day;
            if (_sdUi.closedDay) sdClosedRows().forEach(function (r) { _sdUi.closedExpanded['c:' + _sdUi.mode + ':' + r.book_id] = true; });   // open the books so the day's rungs show
            sdSave();
            sdRenderC2(); sdRenderClosed();
            var c = document.getElementById('sd-closed'); if (c && _sdUi.closedDay) c.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
    });
}

// ── C6 holding time, C7 execution (plan §5 D) ──────────────────────────────
function sdRenderC6() {
    var el = document.getElementById('sd-c6'); var d = _sd.data; if (!el || !d) return;
    el.innerHTML = sdCardHead('c6', 'Holding time', 'closed rungs in the range') + (_sdUi.collapsed.c6 ? '' : '<div class="sd-chart" id="sd-c6chart"></div>');
    sdWireToggles(el);
    if (_sdUi.collapsed.c6) return;
    var h = ScalpCalc.holdingHistogram(sdFiltered(), sdRange());
    var mx = Math.max.apply(null, h.map(function (b) { return b.count; }).concat([1]));
    document.getElementById('sd-c6chart').innerHTML = '<div class="sd-hist">' + h.map(function (b) {
        return '<div class="sd-hrow"><span>' + b.label + '</span><div class="sd-hbar"><i style="width:' + (b.count / mx * 100).toFixed(0) + '%"></i></div><b>' + b.count + '</b></div>';
    }).join('') + '</div>';
}
function sdRenderC7() {
    var el = document.getElementById('sd-c7'); var d = _sd.data; if (!el || !d) return;
    el.innerHTML = sdCardHead('c7', 'Execution', 'entries: fill vs decision price (points, worse = positive) · time to fill') + (_sdUi.collapsed.c7 ? '' : '<div class="sd-chart" id="sd-c7chart"></div>');
    sdWireToggles(el);
    if (_sdUi.collapsed.c7) return;
    var ex = ScalpCalc.execution(sdFiltered(), sdRange());
    var host = document.getElementById('sd-c7chart');
    if (!ex.length) { host.innerHTML = '<div class="sd-empty">No entries in the range.</div>'; return; }
    var avgP = ex.reduce(function (s, x) { return s + x.points; }, 0) / ex.length;
    var fills = ex.filter(function (x) { return x.firstOfOrder && x.seconds != null; });
    var avgS = fills.length ? fills.reduce(function (s, x) { return s + x.seconds; }, 0) / fills.length : null;
    host.innerHTML = '<div class="sd-note">' + ex.length + ' entries · average ' + avgP.toFixed(2) + ' points worse · average time to fill ' + (avgS == null ? '-' : avgS.toFixed(1) + ' s') + '</div>'
        + '<table class="sd-tbl sd-small"><thead><tr><th>Entry</th><th>Book</th><th class="r">Points</th><th class="r">Fill time</th></tr></thead><tbody>'
        + ex.slice().reverse().slice(0, 20).map(function (x) {
            var b = d.booksById[x.book_id] || {};
            return '<tr><td>' + sdDT(x.at) + '</td><td>' + sdEsc(b.display_name || '') + '</td><td class="r ' + (x.points > 0 ? 'sd-neg' : (x.points < 0 ? 'sd-pos' : '')) + '">' + x.points.toFixed(2) + '</td><td class="r">' + (x.seconds == null ? '-' : x.seconds.toFixed(1) + ' s') + '</td></tr>';
        }).join('') + '</tbody></table>';
}

// ── E. positions table, open rungs in the view (plan §5 E; follows Strategy / Books / Direction, owner 14-Dec) ────────────────────────
var SD_POS_COLS = '<colgroup><col style="width:21%"><col style="width:5%"><col style="width:4.5%"><col style="width:6.5%">'
    + '<col class="nc"><col class="nc"><col class="nc"><col class="nc"><col class="nc"><col class="nc"><col class="nc"><col style="width:40px"><col style="width:26px"></colgroup>';
function sdRenderPositions() {
    var el = document.getElementById('sd-pos'); var d = _sd.data; if (!el || !d) return;
    var ltp = sdLtp(); var now = Date.now(); var rg = sdRange();
    var open = sdOpenShown();
    var byBook = {}; open.forEach(function (r) { (byBook[r.book_id] = byBook[r.book_id] || []).push(r); });
    var books = (d.books || []).filter(function (b) {
        var s = d.stratById[b.strategy_id];
        return byBook[b.id] || (b.enabled && !b.hidden && s && s.enabled && sdBookShown(b));
    });
    var totLots = open.reduce(function (n, r) { return n + Number(r.qty_lots || 0); }, 0);
    var h = '<div class="sd-sech"><b>Positions</b><small>' + sdOpenScope() + ' · ' + open.length + ' rungs · ' + totLots + ' lots · amounts in ' + sdUnitCaption() + '</small><span class="sd-sp"></span>'
        + '<span class="sd-legend"><i class="sd-sd"></i>resting <i class="sd-sd a"></i>parked (price range) <i class="sd-sd r"></i>unprotected</span></div>';
    if (!books.length) { el.innerHTML = h + '<div class="sd-card"><div class="sd-empty">No ' + _sdUi.mode + ' books.</div></div>'; return; }
    h += '<div class="sd-tblwrap"><table class="sd-tbl sd-pt">' + SD_POS_COLS + '<thead><tr><th>Book</th><th>Side</th><th class="r">Rungs</th><th class="r">Lots<br>qty</th>'
        + '<th class="r">Avg<br>entry</th><th class="r">Exposure<br>margin</th><th class="r">Next<br>buy</th><th class="r">Next<br>target</th><th class="r">LTP</th>'
        + '<th class="r">Live P&amp;L<br>% of exp</th><th class="r">Net<br>closed + live</th><th></th><th></th></tr></thead><tbody>';
    books.forEach(function (b) {
        var s = d.stratById[b.strategy_id] || {}; var sp = s.params || {}; var ct = b.contract || {};
        var exch = ct.exchange || sdExch(ct.symbol);
        var rs = (byBook[b.id] || []).slice().sort(function (a, c) { return (c.rung_no || 0) - (a.rung_no || 0); });
        var lots = rs.reduce(function (n, r) { return n + Number(r.qty_lots || 0); }, 0);
        var units = rs.reduce(function (n, r) { return n + Number(r.qty_open_units != null ? r.qty_open_units : r.qty_units || 0); }, 0);
        var exp = rs.reduce(function (t, r) { return t + ScalpCalc.rungExposure(r); }, 0);
        var mrg = exp * ScalpCalc.marginRate(b) / 100;
        var px = ScalpCalc.priceOf(ct.symbol, ltp, d.lastClose);
        var pnl = rs.reduce(function (t, r) { return t + ScalpCalc.rungUnrealised(r, ScalpCalc.priceOf(r.symbol, ltp, d.lastClose).price); }, 0);
        var real = ScalpCalc.realised((d.rungs || []).filter(function (r) { return r.book_id === b.id; }), rg, d.booksById);
        var nextT = rs.reduce(function (m, r) { var t = Number(r.target); return t > 0 && (m == null || (ScalpCalc.isLong(r) ? t < m : t > m)) ? t : m; }, null);
        var nb = Number(b.next_entry_level) || null;
        var dist = (nb && px.price) ? (nb - px.price) : null;
        var rd = ScalpCalc.rollDay(ct.expiry, sp.roll_days_before, ct.open_days);
        var tps = rs.map(ScalpCalc.tpState); var worst = ScalpCalc.worstTp(tps);
        var resting = tps.filter(function (t) { return t === 'green'; }).length;
        var key = _sdUi.mode + ':' + b.id; var exp1 = !!_sdUi.expanded[key];
        var avg = units ? rs.reduce(function (t, r) { return t + Number(r.entry_price) * Number(r.qty_open_units != null ? r.qty_open_units : r.qty_units); }, 0) / units : 0;
        h += '<tr class="sd-bk" data-key="' + key + '"><td><span class="sd-car">' + (rs.length ? (exp1 ? '▾' : '▸') : '') + '</span><b>' + sdEsc(b.display_name) + '</b>'
            + '<div class="sd-sub">' + (ct.expiry ? '<span class="' + (ScalpCalc.rollSoon(rd, now) ? 'sd-amber' : '') + '">exp ' + sdD(ct.expiry) + ' · rolls ' + sdD(rd) + ' ' + sdEsc(sp.roll_time || '') + '</span>' : '') + (b.enabled ? '' : (rs.length ? ' · <span class="sd-amber" title="Book disabled — the engine no longer manages these rungs; enabling checks them first">disabled — not managed</span>' : ' · disabled')) + '</div></td>'
            + '<td><span class="sd-side ' + (String(sp.direction).toLowerCase() === 'short' ? 'short' : '') + '">' + (String(sp.direction).toLowerCase() === 'short' ? 'SHORT' : 'LONG') + '</span></td>'
            + '<td class="r">' + (rs.length || 'FLAT') + '</td><td class="r">' + lots + '<div class="sd-sub">' + sdInt(units) + '</div></td>'
            + '<td class="r">' + sdPx(avg, exch) + '</td><td class="r">' + sdAmt(exp) + '<div class="sd-sub">' + sdAmt(mrg) + '</div></td>'
            + '<td class="r">' + sdPx(nb, exch) + (dist != null ? '<div class="sd-sub">' + sdPx(dist, exch) + ' · ' + sdPct(dist / px.price * 100) + '</div>' : '') + '</td>'
            + '<td class="r">' + sdPx(nextT, exch) + '</td><td class="r sd-ltpc"><span class="sd-ltp" title="' + (px.live ? 'live' : 'last close') + '">' + sdPx(px.price, exch) + '</span></td>'
            + '<td class="r">' + sdMoney(pnl) + '<div class="sd-sub">' + (exp ? sdPct(pnl / exp * 100) : '-') + '</div></td>'
            + '<td class="r">' + sdMoney(real.net + pnl) + '</td>'
            + '<td class="c">' + (worst ? '<i class="sd-sd ' + (worst === 'amber' ? 'a' : worst === 'red' ? 'r' : '') + '" title="' + resting + ' of ' + rs.length + ' resting"></i><div class="sd-sub">' + resting + ' / ' + rs.length + '</div>' : '') + '</td>'
            + '<td class="c">' + (rs.length ? '<span class="sd-x" data-close="book" data-book="' + b.id + '" title="Close all ' + rs.length + ' rungs">✕</span>' : '') + '</td></tr>';
        if (exp1) rs.forEach(function (r) {
            var rp = ScalpCalc.priceOf(r.symbol, ltp, d.lastClose).price;
            var up = ScalpCalc.rungUnrealised(r, rp); var tp = ScalpCalc.tpState(r);
            var u = Number(r.qty_open_units != null ? r.qty_open_units : r.qty_units);
            h += '<tr class="sd-rg"><td>#' + (r.rung_no || '?') + ' · ' + sdDT(r.entry_at) + (r.symbol !== ct.symbol ? ' <span class="sd-amber" title="old contract">' + sdEsc(String(r.symbol).replace(/^[A-Z]+:/, '')) + '</span>' : '') + '</td>'
                + '<td>' + sdAge(r.entry_at, now) + '</td><td></td><td class="r">' + r.qty_lots + ' <span class="sd-fa">(' + sdInt(u) + ')</span></td>'
                + '<td class="r">' + sdPx(r.entry_price, exch) + '</td><td class="r">' + sdAmt(ScalpCalc.rungExposure(r)) + '</td><td></td>'
                + '<td class="r">' + sdPx(r.target, exch) + '</td><td></td><td class="r">' + sdMoney(up) + '</td><td></td>'
                + '<td class="c">' + (tp ? '<i class="sd-sd ' + (tp === 'amber' ? 'a' : tp === 'red' ? 'r' : '') + '" title="' + sdEsc(sdTpTip(r)) + '"></i>' : '') + '</td>'
                + '<td class="c"><span class="sd-x" data-close="rung" data-book="' + b.id + '" data-rung="' + r.id + '" title="Close this rung">✕</span></td></tr>';
        });
    });
    h += '</tbody></table></div>';
    el.innerHTML = h;
    el.querySelectorAll('tr.sd-bk').forEach(function (tr) {
        tr.addEventListener('click', function (e) {
            if (e.target.closest('.sd-x')) return;
            var k = tr.dataset.key; _sdUi.expanded[k] = !_sdUi.expanded[k]; sdSave(); sdRenderPositions();
        });
    });
    el.querySelectorAll('.sd-x').forEach(function (x) {
        x.addEventListener('click', function (e) { e.stopPropagation(); sdCloseModal(x.dataset.book, x.dataset.close === 'rung' ? x.dataset.rung : null); });
    });
}
function sdTpTip(r) {
    var st = r.tp_state || {};
    if (st.state === 'resting') return 'Take-profit resting at ' + (st.price || r.target);
    if (st.state === 'parked') return 'Parked' + (st.marker ? ' — ' + st.marker.replace(/_/g, ' ') : '');
    return 'Unprotected' + (st.marker ? ' — ' + st.marker.replace(/_/g, ' ') : '') + (st.reason ? ' · ' + st.reason : '');
}

// ── F. closed rungs (plan §5 F) ────────────────────────────────────────────
function sdClosedRows() {
    var d = _sd.data; var rg = sdRange();
    var rows = sdFiltered().filter(function (r) { return ScalpCalc.isClosed(r) && ScalpCalc.inRange(r.exit_at ? new Date(r.exit_at).getTime() : null, rg); });
    if (_sdUi.closedDay) rows = rows.filter(function (r) { return ScalpCalc.istDate(r.exit_at) === _sdUi.closedDay; });
    return rows;
}
var SD_CL_COLS = '<colgroup><col style="width:22%"><col style="width:5%"><col style="width:9%"><col class="nc"><col class="nc"><col style="width:7%"><col style="width:7%"><col class="nc"><col class="nc"><col class="nc"></colgroup>';
function sdRenderClosed() {
    var el = document.getElementById('sd-closed'); var d = _sd.data; if (!el || !d) return;
    var rows = sdClosedRows();
    var byBook = {}; rows.forEach(function (r) { (byBook[r.book_id] = byBook[r.book_id] || []).push(r); });
    var tot = ScalpCalc.realised(rows, { from: null, to: Infinity }, d.booksById);
    var h = '<div class="sd-sech"><b>Closed rungs</b><small>' + (_sdUi.closedDay ? 'exits on ' + sdD(_sdUi.closedDay) + ' <span class="sd-chipx" id="sd-dayclear">✕ all days</span>' : 'range ' + sdRangeLabel())
        + ' · ' + rows.length + ' rungs · ' + tot.wins + 'W / ' + tot.losses + 'L · net ' + String(sdAmt(tot.net)).replace(/<[^>]+>/g, '') + '</small><span class="sd-sp"></span>'
        + sdExportMenuHtml() + '</div>';
    if (!rows.length) { el.innerHTML = h + '<div class="sd-card"><div class="sd-empty">No closed rungs for these filters.</div></div>'; sdWireClosed(el); return; }
    h += '<div class="sd-tblwrap"><table class="sd-tbl sd-pt">' + SD_CL_COLS + '<thead><tr><th>Book / rung</th><th>Side</th><th class="r">Rungs · lots<br>qty</th>'
        + '<th class="r">Avg<br>entry</th><th class="r">Avg<br>exit</th><th>Exit<br>reason</th><th class="r">Holding<br>time</th>'
        + '<th class="r">Realised<br>gross</th><th class="r">Charges</th><th class="r">Net</th></tr></thead><tbody>';
    Object.keys(byBook).forEach(function (bid) {
        var b = d.booksById[bid] || { display_name: '(unknown book)' }; var rs = byBook[bid];
        var exch = sdExch(rs[0].symbol);
        var t = ScalpCalc.realised(rs, { from: null, to: Infinity }, d.booksById);
        var units = rs.reduce(function (n, r) { return n + Number(r.qty_units || 0); }, 0);
        var ae = units ? rs.reduce(function (s, r) { return s + r.entry_price * r.qty_units; }, 0) / units : 0;
        var ax = units ? rs.reduce(function (s, r) { return s + r.exit_price * r.qty_units; }, 0) / units : 0;
        var hold = rs.reduce(function (s, r) { return s + (ScalpCalc.holdingHours(r) || 0); }, 0) / rs.length;
        var key = 'c:' + _sdUi.mode + ':' + bid; var ex = !!_sdUi.closedExpanded[key];
        var sideTxt = ScalpCalc.isLong(rs[0]) ? 'LONG' : 'SHORT';
        h += '<tr class="sd-bk" data-ckey="' + key + '"><td><span class="sd-car">' + (ex ? '▾' : '▸') + '</span><b>' + sdEsc(b.display_name) + '</b><div class="sd-sub">' + t.wins + 'W / ' + t.losses + 'L · ' + sdEsc(String(rs[0].symbol || '').replace(/^[A-Z]+:/, '')) + '</div></td>'
            + '<td><span class="sd-side ' + (sideTxt === 'SHORT' ? 'short' : '') + '">' + sideTxt + '</span></td>'
            + '<td class="r">' + rs.length + ' · ' + t.lots + '<div class="sd-sub">' + sdInt(units) + '</div></td>'
            + '<td class="r">' + sdPx(ae, exch) + '</td><td class="r">' + sdPx(ax, exch) + '</td><td></td><td class="r">' + sdHours(hold) + '</td>'
            + '<td class="r">' + sdMoney(t.gross) + '</td><td class="r">' + sdAmt(-t.charges) + '</td><td class="r">' + sdMoney(t.net) + '</td></tr>';
        if (ex) rs.slice().sort(function (a, c) { return String(c.exit_at).localeCompare(String(a.exit_at)); }).forEach(function (r) {
            var c = ScalpCalc.rungCharges(r, b);
            h += '<tr class="sd-rg"><td>#' + (r.rung_no || '?') + ' · ' + sdDT(r.entry_at) + ' → ' + sdDT(r.exit_at) + '</td><td></td>'
                + '<td class="r">' + r.qty_lots + ' <span class="sd-fa">(' + sdInt(r.qty_units) + ')</span></td><td class="r">' + sdPx(r.entry_price, exch) + '</td>'
                + '<td class="r">' + sdPx(r.exit_price, exch) + '</td><td>' + sdEsc(r.exit_reason || '') + '</td><td class="r">' + sdHours(ScalpCalc.holdingHours(r)) + '</td>'
                + '<td class="r">' + sdMoney(r.realised_pnl) + '</td><td class="r">' + sdAmt(-c) + '</td><td class="r">' + sdMoney(ScalpCalc.rungNet(r, b)) + '</td></tr>';
        });
    });
    h += '<tr class="sd-tot"><td>Total</td><td></td><td class="r">' + rows.length + ' · ' + tot.lots + '</td><td></td><td></td><td></td><td></td>'
        + '<td class="r">' + sdMoney(tot.gross) + '</td><td class="r">' + sdAmt(-tot.charges) + '</td><td class="r">' + sdMoney(tot.net) + '</td></tr></tbody></table></div>';
    el.innerHTML = h;
    sdWireClosed(el);
}
function sdWireClosed(el) {
    el.querySelectorAll('tr.sd-bk[data-ckey]').forEach(function (tr) {
        tr.addEventListener('click', function () { var k = tr.dataset.ckey; _sdUi.closedExpanded[k] = !_sdUi.closedExpanded[k]; sdSave(); sdRenderClosed(); });
    });
    var dc = document.getElementById('sd-dayclear'); if (dc) dc.addEventListener('click', function () { _sdUi.closedDay = null; sdSave(); sdRenderC2(); sdRenderClosed(); });
    sdWireExportMenu();
}
/** Export choices: closed rungs as shown (filters + range + day), all closed rungs of this mode, or the open positions. */
function sdExportMenuHtml() {
    var ico = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="2" y="1.5" width="12" height="13" rx="1.5" fill="#ecfdf5" stroke="#059669"/><path d="M2 5.5h12M2 9.5h12M6.5 1.5v13" stroke="#059669" stroke-width="1"/></svg>';
    function item(x, title, sub) {
        return '<button type="button" class="sd-xi" data-x="' + x + '"><span class="sd-xic">' + ico + '</span><span class="sd-xt"><b>' + title + '</b><small>' + sub + '</small></span><span class="sd-xn" id="sd-xn-' + x + '"></span></button>';
    }
    return '<span class="sd-ddwrap"><button class="sd-btn" id="sd-export">Export ⤓</button><div class="sd-xm" id="sd-export-pop" style="display:none" role="menu">'
        + '<div class="sd-xh">Export to Excel <small>linked formulas</small></div>'
        + '<div class="sd-xg">Closed rungs</div>'
        + item('shown', 'As shown', 'Current filters, range and day')
        + item('all', 'All', 'Every closed rung in this mode')
        + '<div class="sd-xg">Open positions</div>'
        + item('open', 'Whole open book', 'Priced live, or at last close')
        + '</div></span>';
}
function sdWireExportMenu() {
    var btn = document.getElementById('sd-export'), pop = document.getElementById('sd-export-pop'); if (!btn || !pop) return;
    function counts() {
        var d = _sd.data || {}; var all = (d.rungs || []);
        var n = { shown: sdClosedRows().length, all: all.filter(ScalpCalc.isClosed).length, open: sdOpenShown().length };
        Object.keys(n).forEach(function (k) {
            var el = document.getElementById('sd-xn-' + k); if (el) el.textContent = n[k] + (k === 'open' ? ' open' : ' rungs');
            var it = pop.querySelector('[data-x="' + k + '"]'); if (it) it.disabled = !n[k];
        });
    }
    btn.addEventListener('click', function (e) { e.stopPropagation(); var show = pop.style.display === 'none'; if (show) counts(); pop.style.display = show ? '' : 'none';
        if (show) {   // open upwards when the menu would run off the bottom of the page
            pop.style.top = ''; pop.style.bottom = '';
            var sc = btn.closest('.fam-scroll'); var lim = sc ? sc.getBoundingClientRect().bottom : window.innerHeight;
            if (pop.getBoundingClientRect().bottom > lim - 8) { pop.style.top = 'auto'; pop.style.bottom = 'calc(100% + 6px)'; }
        } btn.classList.toggle('on', show); });
    pop.addEventListener('click', function (e) { e.stopPropagation(); });
    document.addEventListener('click', function () { pop.style.display = 'none'; btn.classList.remove('on'); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { pop.style.display = 'none'; btn.classList.remove('on'); } });
    pop.querySelectorAll('.sd-xi').forEach(function (w) {
        w.addEventListener('click', function () {
            pop.style.display = 'none'; btn.classList.remove('on');
            var d = _sd.data;
            if (w.dataset.x === 'open') return sdExportOpen();
            var rows = w.dataset.x === 'all' ? (d.rungs || []).filter(ScalpCalc.isClosed) : sdClosedRows();
            if (!rows.length) { sdToast('No closed rungs to export', 'info'); return; }
            sdExportClosed(rows, w.dataset.x === 'all' ? 'all' : 'filtered');
        });
    });
}
function sdIst(t) { return t ? new Date(new Date(t).getTime() + 330 * 60000) : null; }
/** Excel with linked formulas (house rule A.7): net = gross − charges per row; totals are SUMs. */
function sdExportClosed(rows, tag) {
    if (typeof wmsExportExcel !== 'function') { sdToast('Export engine not loaded', 'error'); return; }
    var d = _sd.data;
    rows = rows.slice().sort(function (a, b) { return String(a.exit_at).localeCompare(String(b.exit_at)); });
    var cols = [
        { header: 'Book', type: 'text', width: 30 }, { header: 'Rung', type: 'text', width: 7 }, { header: 'Contract', type: 'text', width: 22 },
        { header: 'Side', type: 'text', width: 7 }, { header: 'Entry', type: 'date', format: 'dd-mmm-yy hh:mm', width: 16 }, { header: 'Exit', type: 'date', format: 'dd-mmm-yy hh:mm', width: 16 },
        { header: 'Lots', type: 'qty', width: 7 }, { header: 'Quantity', type: 'qty', width: 10 }, { header: 'Entry price', type: 'price', width: 12 },
        { header: 'Exit price', type: 'price', width: 12 }, { header: 'Exit reason', type: 'text', width: 11 }, { header: 'Holding (h)', type: 'price', width: 10 },
        { header: 'Realised gross', type: 'amount', width: 14 }, { header: 'Charges', type: 'amount', width: 12 }, { header: 'Net', type: 'amount', width: 14 }
    ];
    var first = 2, data = rows.map(function (r, i) {
        var b = d.booksById[r.book_id] || {}; var n = first + i; var c = ScalpCalc.rungCharges(r, b);
        return [b.display_name || '', r.rung_no ? '#' + r.rung_no : '', r.symbol || '', ScalpCalc.isLong(r) ? 'LONG' : 'SHORT', sdIst(r.entry_at), sdIst(r.exit_at),
            Number(r.qty_lots), Number(r.qty_units), Number(r.entry_price), Number(r.exit_price), r.exit_reason || '', Number((ScalpCalc.holdingHours(r) || 0).toFixed(2)),
            Number(r.realised_pnl), -c, { formula: 'M' + n + '+N' + n, result: Number(r.realised_pnl) - c }];
    });
    var last = first + rows.length - 1;
    var tot = ScalpCalc.realised(rows, { from: null, to: Infinity }, d.booksById);
    wmsExportExcel({
        filename: 'Scalp_closed_rungs_' + tag + '_' + _sdUi.mode + '_' + ScalpCalc.istDate(Date.now()) + '.xlsx',
        sheets: [{ name: 'Closed rungs', columns: cols, sections: [
            { type: 'header' }, { type: 'data', rows: data },
            { type: 'total', values: [null, null, null, null, null, null, { formula: 'SUM(G' + first + ':G' + last + ')', result: tot.lots }, null, null, null, null, null,
                { formula: 'SUM(M' + first + ':M' + last + ')', result: tot.gross }, { formula: 'SUM(N' + first + ':N' + last + ')', result: -tot.charges },
                { formula: 'SUM(O' + first + ':O' + last + ')', result: tot.net }] }
        ], printSetup: { orientation: 'landscape', fitToPage: true } }]
    });
}
/** Open positions (open rungs in the view, this mode): exposure = qty × entry; unrealised = (LTP − entry) × qty (short: the mirror). */
function sdExportOpen() {
    if (typeof wmsExportExcel !== 'function') { sdToast('Export engine not loaded', 'error'); return; }
    var d = _sd.data; var ltp = sdLtp();
    var rows = sdOpenShown().sort(function (a, b) { return String(a.entry_at).localeCompare(String(b.entry_at)); });
    if (!rows.length) { sdToast('No open positions', 'info'); return; }
    var cols = [
        { header: 'Book', type: 'text', width: 30 }, { header: 'Rung', type: 'text', width: 7 }, { header: 'Contract', type: 'text', width: 22 },
        { header: 'Side', type: 'text', width: 7 }, { header: 'Entry', type: 'date', format: 'dd-mmm-yy hh:mm', width: 16 },
        { header: 'Lots', type: 'qty', width: 7 }, { header: 'Quantity', type: 'qty', width: 10 }, { header: 'Entry price', type: 'price', width: 12 },
        { header: 'Target', type: 'price', width: 12 }, { header: 'LTP', type: 'price', width: 12 }, { header: 'Exposure', type: 'amount', width: 14 },
        { header: 'Unrealised', type: 'amount', width: 14 }, { header: 'Take-profit', type: 'text', width: 12 }, { header: 'Price basis', type: 'text', width: 11 }
    ];
    var first = 2, ex = 0, un = 0, lots = 0;
    var data = rows.map(function (r, i) {
        var b = d.booksById[r.book_id] || {}; var n = first + i; var long = ScalpCalc.isLong(r);
        var p = ScalpCalc.priceOf(r.symbol, ltp, d.lastClose);
        var q = Number(r.qty_open_units != null ? r.qty_open_units : r.qty_units);
        var e = q * Number(r.entry_price), u = ScalpCalc.rungUnrealised(r, p.price); ex += e; un += u; lots += Number(r.qty_lots);
        var tp = ScalpCalc.tpState(r);
        return [b.display_name || '', r.rung_no ? '#' + r.rung_no : '', r.symbol || '', long ? 'LONG' : 'SHORT', sdIst(r.entry_at),
            Number(r.qty_lots), q, Number(r.entry_price), Number(r.target) || null, p.price,
            { formula: 'G' + n + '*H' + n, result: e },
            { formula: long ? '(J' + n + '-H' + n + ')*G' + n : '(H' + n + '-J' + n + ')*G' + n, result: u },
            tp === 'amber' ? 'parked' : tp === 'red' ? 'unprotected' : 'resting', p.live ? 'live' : 'last close'];
    });
    var last = first + rows.length - 1;
    wmsExportExcel({
        filename: 'Scalp_open_positions_' + _sdUi.mode + '_' + ScalpCalc.istDate(Date.now()) + '.xlsx',
        sheets: [{ name: 'Open positions', columns: cols, sections: [
            { type: 'header' }, { type: 'data', rows: data },
            { type: 'total', values: [null, null, null, null, null, { formula: 'SUM(F' + first + ':F' + last + ')', result: lots }, null, null, null, null,
                { formula: 'SUM(K' + first + ':K' + last + ')', result: ex }, { formula: 'SUM(L' + first + ':L' + last + ')', result: un }, null, null] }
        ], printSetup: { orientation: 'landscape', fitToPage: true } }]
    });
}

// ── close a rung / close all: confirmation, then wms-scalp (plan §5 E point 4) ──
function sdCloseModal(bookId, rungId) {
    var d = _sd.data; var b = d.booksById[bookId]; if (!b) return;
    var rs = (d.rungs || []).filter(function (r) { return r.book_id === bookId && ScalpCalc.isOpen(r) && r.status !== 'pending' && (!rungId || r.id === rungId); });
    if (!rs.length) { sdToast('Nothing open to close', 'info'); return; }
    var ltp = sdLtp(); var exch = sdExch(rs[0].symbol);
    var px = ScalpCalc.priceOf(rs[0].symbol, ltp, d.lastClose);
    var est = rs.reduce(function (t, r) { return t + ScalpCalc.rungUnrealised(r, ScalpCalc.priceOf(r.symbol, ltp, d.lastClose).price); }, 0);
    var lots = rs.reduce(function (n, r) { return n + Number(r.qty_lots); }, 0);
    var tps = rs.filter(function (r) { return ScalpCalc.tpState(r) === 'green'; }).length;
    var title = rungId ? 'Close rung #' + (rs[0].rung_no || '?') + ' — ' + b.display_name : 'Close all — ' + b.display_name;
    var body = '<table class="sd-kv">'
        + '<tr><td>Rungs · lots</td><td class="r">' + rs.length + ' · ' + lots + ' (' + sdInt(rs.reduce(function (n, r) { return n + Number(r.qty_open_units != null ? r.qty_open_units : r.qty_units); }, 0)) + ')</td></tr>'
        + '<tr><td>Live price</td><td class="r"><span class="sd-ltp">' + sdPx(px.price, exch) + '</span>' + (px.live ? '' : ' <small>last close — no live price</small>') + '</td></tr>'
        + '<tr><td>Estimated P&amp;L</td><td class="r">' + sdMoney(est) + '</td></tr>'
        + '<tr><td>Take-profits cancelled first</td><td class="r">' + tps + '</td></tr></table>'
        + '<p class="sd-note">The engine (<code>wms-scalp</code>) cancels the take-profit' + (rs.length > 1 ? 's' : '') + ', waits for the confirmation, then sends one market exit'
        + (b.mode === 'live' ? ' to the broker.' : ' (paper — simulated).') + '</p>';
    sdModal(title, body, rungId ? 'Close rung' : 'Close ' + rs.length + ' rung' + (rs.length > 1 ? 's' : ''), async function (done) {
        var payload = rungId ? { action: 'manual_close', book_id: bookId, rung_ids: [rungId] } : { action: 'close_all', book_id: bookId };
        var j = await sdEngine(payload);
        done(j.ok ? '✓ ' + ((j.notes || []).join(' · ') || 'sent') : '✕ ' + (j.error || 'failed'), j.ok);
        if (j.ok) setTimeout(sdRefresh, 1500);
    }, true);
}
async function sdEngine(payload) {
    try {
        var r = await fetch(SUPABASE_URL + '/functions/v1/wms-scalp', {
            method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(payload)
        });
        var j = await r.json().catch(function () { return { error: 'response was not JSON (HTTP ' + r.status + ')' }; });
        if (!r.ok && !j.error) j.error = 'HTTP ' + r.status;
        return j;
    } catch (e) { return { ok: false, error: e && e.message || String(e) }; }
}

// ── modal shell (plan §9.1) ────────────────────────────────────────────────
function sdModal(title, bodyHtml, okLabel, onOk, danger, opts) {
    opts = opts || {};
    var host = document.getElementById('sd-modal-host'); if (!host) return;
    host.innerHTML = '<div class="sd-mback"><div class="sd-modal ' + (opts.wide ? 'wide' : '') + '"><div class="sd-mh"><b>' + sdEsc(title) + '</b><span class="sd-sp"></span><span class="sd-mx" title="Close (Esc)">✕</span></div>'
        + '<div class="sd-mb">' + bodyHtml + '</div><div class="sd-mmsg" id="sd-mmsg"></div>'
        + '<div class="sd-mf"><button class="sd-btn" id="sd-mcancel">' + (okLabel ? 'Cancel' : 'Close') + '</button>'
        + (okLabel ? '<button class="sd-btn ' + (danger ? 'sd-danger' : 'sd-primary') + '" id="sd-mok">' + sdEsc(okLabel) + '</button>' : '') + '</div></div></div>';
    var dirty = false;
    host.querySelectorAll('input,select,textarea').forEach(function (i) { i.addEventListener('input', function () { dirty = true; }); });
    function close(force) {
        if (!force && dirty && opts.confirmDiscard && !window.confirm('Discard the changes?')) return;
        host.innerHTML = ''; document.removeEventListener('keydown', onKey);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    document.addEventListener('keydown', onKey);
    host.querySelector('.sd-mx').addEventListener('click', function () { close(); });
    host.querySelector('#sd-mcancel').addEventListener('click', function () { close(); });
    host.querySelector('.sd-mback').addEventListener('click', function (e) { if (e.target.classList.contains('sd-mback')) close(); });
    var ok = host.querySelector('#sd-mok');
    if (ok) ok.addEventListener('click', async function () {
        ok.disabled = true; var msg = document.getElementById('sd-mmsg'); msg.innerHTML = '<span class="sd-meta">Working…</span>';
        await onOk(function (text, success) {
            msg.innerHTML = '<span class="' + (success ? 'sd-okmsg' : 'sd-errmsg') + '">' + sdEsc(text) + '</span>';
            if (success) { ok.style.display = 'none'; var c = host.querySelector('#sd-mcancel'); if (c) c.textContent = 'Close'; dirty = false; }
            else ok.disabled = false;
        }, host);
    });
    if (opts.onOpen) opts.onOpen(host);
}

// ============================================================================
// ACTIVITY PAGE (plan §5 G)
// ============================================================================
// Signals and events, and Log, dropped 13-Dec (your call): trades show on the Dashboard, missed signals raise alerts, and the engine keeps no run log.
var SD_ACT_TABS = [['alerts', 'Alerts'], ['orders', 'Orders']];
function sdRenderActivity() {
    var el = document.getElementById('sd-page-activity'); if (!el || !_sd.data) return;
    var tab = SD_ACT_TABS.some(function (t) { return t[0] === _sdUi.activityTab; }) ? _sdUi.activityTab : 'alerts';
    el.innerHTML = '<div class="sd-tabs">' + SD_ACT_TABS.map(function (t) { return '<button class="sd-tab ' + (t[0] === tab ? 'on' : '') + '" data-t="' + t[0] + '">' + t[1] + '</button>'; }).join('')
        + '<span class="sd-sp"></span><span class="sd-meta">' + _sdUi.mode + ' · Scalp only</span></div><div id="sd-act-body"><div class="sd-meta">Loading…</div></div>';
    el.querySelectorAll('.sd-tab').forEach(function (b) { b.addEventListener('click', function () { _sdUi.activityTab = b.dataset.t; sdSave(); sdRenderActivity(); }); });
    if (tab === 'alerts') { sdRenderAlerts(); return; }
    sdLoadActivity().then(function () {
        if (_sdUi.activityTab !== tab) return;   // the user moved to another tab while this loaded
        sdRenderOrders();
    });
}
async function sdGet(table, q) {
    var r = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?' + q, { headers: wmsHeaders() });
    if (!r.ok) throw new Error(table + ': HTTP ' + r.status);
    return await r.json();
}
/** Activity tables load only when the page is opened (not on every dashboard refresh). */
async function sdLoadActivity() {
    var a = _sd.activity; if (a.loadedAt && Date.now() - a.loadedAt < 30000 && a.mode === _sdUi.mode) return;
    var d = _sd.data;
    var codes = (d.strategies || []).map(function (s) { return s.code; });
    try {
        var res = await Promise.all([
            sdGet('wms_live_commands', 'select=id,created_at,placed_at,filled_at,strategy_name,action,validity,order_kind,payload,status,broker_status,filled_qty,avg_fill_price,error_code,error_message,broker_order_id,parent_command_id,changed_outside'
                + '&signal_source=eq.scalp&strategy_name=in.(' + codes.map(encodeURIComponent).join(',') + ')&order=created_at.desc&limit=300')
        ]);
        a.orders = res[0]; a.loadedAt = Date.now(); a.mode = _sdUi.mode; a.err = null;
    } catch (e) { a.err = e.message; }
}
function sdActErr() { return _sd.activity.err ? '<div class="sd-error">⛔ Could not load: ' + sdEsc(_sd.activity.err) + '</div>' : ''; }
function sdRenderAlerts() {
    var host = document.getElementById('sd-act-body'); var d = _sd.data;
    function isOpenAlert(a) { return !a.resolved_at && a.severity !== 'info'; }
    var al = (d.alerts || []).slice().sort(function (a, b) { return (isOpenAlert(a) ? 0 : 1) - (isOpenAlert(b) ? 0 : 1) || String(b.last_seen).localeCompare(String(a.last_seen)); });
    if (!al.length) { host.innerHTML = '<div class="sd-empty">No Scalp alerts.</div>'; return; }
    var sev = { critical: 'r', warn: 'a', warning: 'a', info: 'g' };
    host.innerHTML = '<div class="sd-tblwrap"><table class="sd-tbl sd-pt" style="table-layout:fixed"><colgroup><col style="width:26px"><col style="width:40%"><col style="width:13%"><col style="width:6%"><col style="width:11%"><col style="width:11%"><col style="width:11%"><col style="width:8%"></colgroup><thead><tr><th></th><th>Alert</th><th>Strategy</th><th class="r">Seen</th><th>First</th><th>Last</th><th>Escalated</th><th>State</th></tr></thead><tbody>'
        + al.map(function (a) {
            var s = d.stratById[a.strategy_id];
            return '<tr class="' + (isOpenAlert(a) ? '' : 'sd-dim') + '"><td class="c"><i class="sd-sd ' + (sev[a.severity] || 'a') + '" title="' + sdEsc(a.severity) + '"></i></td>'
                + '<td>' + sdEsc(a.title) + '<div class="sd-sub">' + sdEsc(a.event_key || '') + '</div></td><td>' + sdEsc(s ? s.display_name : '') + '</td>'
                + '<td class="r">' + (a.occurrences || 1) + '</td><td>' + sdDT(a.first_seen) + '</td><td>' + sdDT(a.last_seen) + '</td><td>' + (a.escalated_at ? sdDT(a.escalated_at) : '-') + '</td>'
                + '<td>' + (a.resolved_at ? 'resolved ' + sdDT(a.resolved_at) : (a.severity === 'info' ? 'note' : '<b>open</b>')) + '</td></tr>';
        }).join('') + '</tbody></table></div>';
}
/** Seconds → "6.7 s" / "12 min" / "3.1 h". Clock differences can make a few tenths negative; shown as 0. */
function sdDur(sec) {
    sec = Math.max(0, sec);
    if (sec < 60) return sec.toFixed(1) + ' s';
    if (sec < 3600) return Math.round(sec / 60) + ' min';
    return (sec / 3600).toFixed(1) + ' h';
}
function sdRenderOrders() {
    var host = document.getElementById('sd-act-body'); var a = _sd.activity;
    var rows = (a.orders || []).filter(function (o) {
        var f = _sdUi.filters.strategies; if (!f.length) return true;
        var s = (_sd.data.strategies || []).filter(function (x) { return x.code === o.strategy_name; })[0];
        return s && f.indexOf(s.id) >= 0;
    });
    host.innerHTML = sdActErr() + '<div class="sd-tblwrap"><table class="sd-tbl sd-pt"><colgroup><col style="width:9%"><col style="width:10%"><col style="width:14%"><col style="width:5%"><col style="width:4%"><col style="width:8%"><col style="width:9%"><col style="width:9%"><col style="width:8%"><col style="width:8%"><col></colgroup><thead><tr><th>Written</th><th>Strategy</th><th>Kind</th><th>Side</th><th class="r">Lots</th><th>Status</th>'
        + '<th>Placed</th><th>Filled</th><th class="r">Price</th><th class="r">Time to fill</th><th>Broker reason</th></tr></thead><tbody>'
        + (rows.length ? rows.map(function (o) {
            var p = o.payload || {}; var kind = o.action === 'cancel' ? 'Cancel' : (o.order_kind === 'MARKET' ? 'Entry / exit (market)' : (o.validity === 'CARRY' ? 'Take-profit' : (o.order_kind || o.action)));
            var t = (o.filled_at && o.created_at) ? sdDur((new Date(o.filled_at) - new Date(o.created_at)) / 1000) : '-';
            return '<tr><td>' + sdDT(o.created_at) + '</td><td>' + sdEsc(o.strategy_name) + '</td><td>' + sdEsc(kind) + (o.changed_outside ? ' <span class="sd-amber" title="changed in the broker\'s own app">✎</span>' : '') + '</td>'
                + '<td>' + sdEsc(p.side || '') + '</td><td class="r">' + (p.lots || '') + '</td><td>' + sdEsc(o.broker_status || o.status) + '</td>'
                + '<td>' + sdDT(o.placed_at) + '</td><td>' + sdDT(o.filled_at) + '</td><td class="r">' + (o.avg_fill_price ? sdPx(o.avg_fill_price, String(o.strategy_name).indexOf('reliance') >= 0 ? 'NSE' : 'MCX') : '-') + '</td>'
                + '<td class="r">' + t + '</td><td class="sd-wrap">' + sdEsc(o.error_message || '') + '</td></tr>';
        }).join('') : '<tr><td colspan="11" class="sd-empty">No Scalp orders.</td></tr>') + '</tbody></table></div>';
}

// ============================================================================
// CONTROLS PAGE (plan §8, §9)
// ============================================================================
function sdOpenRungs(bookId) { return (_sd.data.rungs || []).filter(function (r) { return r.book_id === bookId && ScalpCalc.isOpen(r); }); }
function sdStratOpen(sid) { return (_sd.data.rungs || []).filter(function (r) { return r.strategy_id === sid && ScalpCalc.isOpen(r); }); }
function sdRenderControls() {
    var el = document.getElementById('sd-page-controls'); var d = _sd.data; if (!el || !d) return;
    var strategies = (d.strategies || []).filter(function (s) { return _sdUi.showRetired || !s.hidden || sdStratOpen(s.id).length; });
    var hiddenN = (d.strategies || []).filter(function (s) { return s.hidden; }).length;
    var h = '<div class="sd-ctlhead"><b>Strategies and books</b><small>' + _sdUi.mode + ' books · settings open in a pop-up</small><span class="sd-sp"></span>'
        + '<button class="sd-btn" id="sd-newstrat">＋ New strategy</button>'
        + '<button class="sd-btn" id="sd-retired">' + (_sdUi.showRetired ? 'Hide retired' : 'Show retired') + (hiddenN ? ' (' + hiddenN + ')' : '') + '</button>'
        + '<button class="sd-btn" id="sd-chase">Chase settings</button></div>';
    if (!strategies.length) h += '<div class="sd-card"><div class="sd-empty">No Scalp strategies.</div></div>';
    strategies.forEach(function (s) {
        var sp = s.params || {}; var books = (d.books || []).filter(function (b) { return b.strategy_id === s.id && (_sdUi.showRetired || !b.hidden || sdOpenRungs(b.id).length); });
        var allPaused = books.length && books.every(function (b) { return b.params && b.params.scalp && b.params.scalp.paused; });
        h += '<div class="sd-scard' + ((_sdUi.stratClosed || {})[s.id] ? ' closed' : '') + '"><div class="sd-shead" data-sid="' + s.id + '" title="Click to collapse / expand"><span class="sd-chev">▾</span><i class="sd-dot ' + (s.enabled ? 'g' : 'o') + '"></i><b class="sd-sn">' + sdEsc(s.display_name || s.code) + '</b>'
            + '<span class="sd-code">' + sdEsc(s.code) + '</span><span class="sd-side ' + (String(sp.direction).toLowerCase() === 'short' ? 'short' : '') + '">' + String(sp.direction || 'long').toUpperCase() + '</span>'
            + (s.hidden ? '<span class="sd-flag">retired</span>' : '')
            + '<span class="sd-skv"><span>Entry <b>' + sdPx(sp.entry_interval, sp.tick_size < 1 ? 'NSE' : 'MCX') + '</b> · target <b>' + sdPx(sp.target_interval, sp.tick_size < 1 ? 'NSE' : 'MCX') + '</b></span>'
            + '<span>Band <b>' + sdPx(sp.band_lower, 'MCX') + ' – ' + sdPx(sp.band_upper, 'MCX') + '</b></span><span>Gap at open <b>' + (sp.multiple_at_gap ? 'one per level' : '1 rung') + '</b></span>'
            + '<span>Roll <b>' + (sp.roll_days_before || '-') + ' trading days · ' + sdEsc(sp.roll_time || '-') + '</b></span><span>Tick <b>' + (sp.tick_size || '-') + '</b></span></span>'
            + '<span class="sd-sp"></span>'
            + '<span class="sd-ib" data-act="run" data-s="' + s.id + '" title="Run now — the engine for this strategy’s enabled books at the current price">⚡</span>'
            + '<span class="sd-ib ' + (allPaused ? 'on' : '') + '" data-act="spause" data-s="' + s.id + '" title="' + (allPaused ? 'Resume all books' : 'Pause all books') + '">' + (allPaused ? '▶' : '⏸') + '</span>'
            + '<span class="sd-ib" data-act="sset" data-s="' + s.id + '" title="Settings">⚙</span>'
            + '<span class="sd-ib" data-act="smore" data-s="' + s.id + '" title="More">⋯</span></div>'
            + '<div class="sd-brow sd-bh"><span></span><span>Book</span><span>Account<br>contract</span><span class="r">Lots<br>per rung</span><span class="r">Lot<br>cap</span><span class="r">TP<br>window</span><span class="r">Next<br>buy</span><span>Flags</span><span></span></div>';
        if (!books.length) h += '<div class="sd-brow"><span></span><span class="sd-meta">No ' + _sdUi.mode + ' books — ⋯ › New book</span></div>';
        books.forEach(function (b) {
            var st = (b.params && b.params.scalp) || {}; var ct = b.contract || {}; var exch = ct.exchange || sdExch(ct.symbol);
            var used = sdOpenRungs(b.id).reduce(function (n, r) { return n + Number(r.qty_lots); }, 0);
            var rd = ScalpCalc.rollDay(ct.expiry, sp.roll_days_before, ct.open_days);
            var dot = !b.enabled ? 'o' : (st.paused ? 'r' : 'g');
            h += '<div class="sd-brow"><i class="sd-dot ' + dot + '" title="' + (!b.enabled ? 'disabled' : st.paused ? 'paused' : 'running') + '"></i>'
                + '<span><b>' + sdEsc(b.display_name) + '</b> <span class="sd-chip ' + (b.mode === 'live' ? 'sd-chip-live' : 'sd-chip-paper') + ' sd-chip-xs">' + b.mode.toUpperCase() + '</span>' + (b.hidden ? ' <span class="sd-flag">retired</span>' : '') + '</span>'
                + '<span>' + sdEsc(b.account ? (b.account.investor || '').replace(/ Pvt Ltd| Private Limited/, '') + ' › ' + (b.account.broker || '').replace(/ Securities/, '') : '-')
                + '<div class="sd-sub">' + sdEsc(String(ct.symbol || '-').replace(/^[A-Z]+:/, '')) + (ct.expiry ? ' · exp ' + sdD(ct.expiry) + ' · rolls ' + sdD(rd) : '') + '</div></span>'
                + '<span class="r">' + (b.exposure_factor || 1) + ' <span class="sd-fa">(' + sdInt((b.exposure_factor || 1) * (ct.lot_size || 0)) + ')</span></span>'
                + '<span class="r">' + (b.lot_cap || '-') + ' <span class="sd-fa">(' + used + ' used)</span></span>'
                + '<span class="r">' + (st.tp_window || 5) + '</span><span class="r">' + sdPx(b.next_entry_level, exch) + '</span>'
                + '<span>' + (st.roll_enabled ? '<span class="sd-flag">roll on</span>' : '<span class="sd-flag a">roll off</span>') + ' '
                + (st.in_ban ? '<span class="sd-flag a">in ban</span>' : '<span class="sd-flag">not in ban</span>') + (st.paused ? ' <span class="sd-flag a">paused</span>' : '') + (b.enabled ? '' : ' <span class="sd-flag">disabled</span>') + '</span>'
                + '<span class="sd-bact"><span class="sd-ib ' + (st.paused ? 'on' : '') + '" data-act="bpause" data-b="' + b.id + '" title="' + (st.paused ? 'Resume entries' : 'Pause entries — take-profits keep working') + '">' + (st.paused ? '▶' : '⏸') + '</span>'
                + '<span class="sd-ib" data-act="bset" data-b="' + b.id + '" title="Settings">⚙</span><span class="sd-ib" data-act="bmore" data-b="' + b.id + '" title="More">⋯</span></span></div>';
        });
        h += '</div>';
    });
    h += '<p class="sd-note">Shown, not changed here: the kill switch (Health page), the order service and the driver (status strip). Close a rung / close all: on the Dashboard’s positions.</p>';
    el.innerHTML = h;
    document.getElementById('sd-retired').addEventListener('click', function () { _sdUi.showRetired = !_sdUi.showRetired; sdSave(); sdRenderControls(); });
    document.getElementById('sd-chase').addEventListener('click', sdChaseModal);
    document.getElementById('sd-newstrat').addEventListener('click', function () { sdNewStrategy(); });
    el.querySelectorAll('.sd-shead[data-sid]').forEach(function (hd) {
        hd.addEventListener('click', function () {
            var id = hd.dataset.sid; _sdUi.stratClosed = _sdUi.stratClosed || {};
            if (_sdUi.stratClosed[id]) delete _sdUi.stratClosed[id]; else _sdUi.stratClosed[id] = true;
            hd.parentNode.classList.toggle('closed', !!_sdUi.stratClosed[id]); sdSave();
        });
    });
    el.querySelectorAll('.sd-ib').forEach(function (b) {
        b.addEventListener('click', function (e) {
            e.stopPropagation(); var act = b.dataset.act;
            if (act === 'run') sdRunNow(b.dataset.s);
            else if (act === 'spause') sdPauseStrategy(b.dataset.s);
            else if (act === 'sset') sdStrategySettings(b.dataset.s);
            else if (act === 'smore') sdMenu(b, sdStrategyMenu(b.dataset.s));
            else if (act === 'bpause') sdPauseBook(b.dataset.b);
            else if (act === 'bset') sdBookSettings(b.dataset.b);
            else if (act === 'bmore') sdMenu(b, sdBookMenu(b.dataset.b));
        });
    });
}
function sdMenu(anchor, items) {
    document.querySelectorAll('.sd-menu').forEach(function (m) { m.remove(); });
    var m = document.createElement('div'); m.className = 'sd-menu';
    items.forEach(function (it) {
        var x = document.createElement('div'); x.className = (it.danger ? 'dz' : '') + (it.disabled ? ' off' : ''); x.textContent = it.label;
        if (it.title) x.title = it.title;
        if (!it.disabled) x.addEventListener('click', function () { m.remove(); it.run(); });
        m.appendChild(x);
    });
    var r = anchor.getBoundingClientRect(); m.style.top = (r.bottom + window.scrollY + 4) + 'px'; m.style.left = Math.max(8, r.right + window.scrollX - 210) + 'px';
    document.body.appendChild(m);
    setTimeout(function () { document.addEventListener('click', function off() { m.remove(); document.removeEventListener('click', off); }); }, 0);
}
function sdStrategyMenu(sid) {
    var s = _sd.data.stratById[sid]; var open = sdStratOpen(sid).length;
    return [
        { label: '＋ New book', run: function () { sdNewBook(sid); } },
        s.enabled ? { label: 'Disable strategy', danger: true, disabled: !!open, title: open ? open + ' open rung(s) — close or disable the books first' : '',
                      run: function () { sdPatchConfirm('at2_strategy', sid, { enabled: false }, 'Disable strategy ' + s.display_name + '?', 'No entries for any of its books; take-profits already resting stay.'); } }
                  : { label: 'Enable strategy', run: function () { sdPatchConfirm('at2_strategy', sid, { enabled: true }, 'Enable strategy ' + s.display_name + '?', 'Its enabled books start trading at the next price crossing.'); } },
        s.hidden ? { label: 'Restore', run: function () { sdPatchConfirm('at2_strategy', sid, { hidden: false }, 'Restore ' + s.display_name + '?', ''); } }
                 : { label: 'Retire (hide)', disabled: s.enabled, title: s.enabled ? 'Disable it first' : '', run: function () { sdPatchConfirm('at2_strategy', sid, { hidden: true }, 'Retire ' + s.display_name + '?', 'Hidden from the lists; kept in the database; Show retired brings it back.'); } }
    ];
}
function sdBookMenu(bid) {
    var b = _sd.data.booksById[bid]; var open = sdOpenRungs(bid);
    return [
        { label: 'Roll now…', run: function () { sdRollNow(bid); } },
        b.enabled ? { label: 'Disable…', danger: true, run: function () { sdDisableBook(bid); } }
                  : { label: 'Enable…', run: function () { sdEnableBook(bid); } },
        b.hidden ? { label: 'Restore', run: function () { sdPatchConfirm('at2_book', bid, { hidden: false }, 'Restore ' + b.display_name + '?', ''); } }
                 : { label: 'Retire (hide)', disabled: b.enabled || !!open.length, title: b.enabled ? 'Disable it first' : (open.length ? 'It still holds rungs' : ''), run: function () { sdPatchConfirm('at2_book', bid, { hidden: true }, 'Retire ' + b.display_name + '?', ''); } }
    ];
}
async function sdPatch(table, id, patch) {
    var r = await fetch(SUPABASE_URL + '/rest/v1/' + table + '?id=eq.' + encodeURIComponent(id), {
        method: 'PATCH', headers: wmsHeaders({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }), body: JSON.stringify(patch)
    });
    var body = await r.text();
    if (!r.ok) return { ok: false, error: body.slice(0, 500) };   // the database's refusal, verbatim
    return { ok: true, row: JSON.parse(body)[0] };
}
function sdPatchConfirm(table, id, patch, title, note) {
    sdModal(title, '<p>' + sdEsc(note || '') + '</p>', 'Confirm', async function (done) {
        var r = await sdPatch(table, id, patch);
        done(r.ok ? '✓ Saved' : '✕ Refused by the database — nothing saved: ' + r.error, r.ok);
        if (r.ok) { await sdRefresh(); }
    });
}

// Book switches live in at2_book.params.scalp (tp_window, roll_enabled, in_ban, paused). Same rules as the
// database function scalp_update_book_settings (186): a window edit and an un-pause poke the engine (armed_at).
async function sdBookSwitches(bid, changes) {
    var b = _sd.data.booksById[bid];
    var params = JSON.parse(JSON.stringify(b.params || {}));
    params.scalp = Object.assign({}, params.scalp || {}, changes);
    var poke = ('tp_window' in changes && Number(changes.tp_window) !== Number((b.params && b.params.scalp || {}).tp_window || 5))
        || (changes.paused === false && (b.params && b.params.scalp || {}).paused);
    var patch = { params: params };
    if (poke && b.enabled) patch.armed_at = new Date().toISOString();
    return sdPatch('at2_book', bid, patch);
}
function sdPauseBook(bid) {
    var b = _sd.data.booksById[bid]; var paused = !!(b.params && b.params.scalp && b.params.scalp.paused);
    sdModal((paused ? 'Resume ' : 'Pause ') + b.display_name + '?',
        '<p>' + (paused ? 'Entries start again; the engine re-checks the price at once.' : 'No new entries. Take-profits keep resting and filling; the roll and alerts carry on.') + '</p>',
        paused ? 'Resume' : 'Pause', async function (done) {
            var r = await sdBookSwitches(bid, { paused: !paused });
            done(r.ok ? '✓ ' + (paused ? 'Resumed' : 'Paused') : '✕ ' + r.error, r.ok); if (r.ok) sdRefresh();
        });
}
function sdPauseStrategy(sid) {
    var s = _sd.data.stratById[sid]; var books = (_sd.data.books || []).filter(function (b) { return b.strategy_id === sid; });
    var allPaused = books.length && books.every(function (b) { return b.params && b.params.scalp && b.params.scalp.paused; });
    sdModal((allPaused ? 'Resume all books of ' : 'Pause all books of ') + (s.display_name || s.code) + '?',
        '<p>' + books.length + ' ' + _sdUi.mode + ' book(s). ' + (allPaused ? 'Entries start again on each.' : 'Entries stop on each; take-profits keep working. You can resume any single book later.') + '</p>',
        allPaused ? 'Resume all' : 'Pause all', async function (done) {
            var errs = [];
            for (var i = 0; i < books.length; i++) { var r = await sdBookSwitches(books[i].id, { paused: !allPaused }); if (!r.ok) errs.push(books[i].display_name + ': ' + r.error); }
            done(errs.length ? '✕ ' + errs.join(' · ') : '✓ Done', !errs.length); sdRefresh();
        });
}
async function sdRunNow(sid) {
    var s = _sd.data.stratById[sid];
    var ids = (_sd.data.books || []).filter(function (b) { return b.strategy_id === sid && b.enabled; }).map(function (b) { return b.id; });
    if (!ids.length) { sdModal('Run now — ' + (s.display_name || s.code), '<p>No enabled ' + _sdUi.mode + ' book.</p>'); return; }
    sdModal('Run now — ' + (s.display_name || s.code), '<p>Runs the whole engine for ' + ids.length + ' enabled book(s) at the current price: entries, take-profits, roll checks.</p>', 'Run now', async function (done) {
        var j = await sdEngine({ action: 'run_now', book_ids: ids });
        done(j.ok ? '✓ ' + ((j.notes || []).join(' · ') || 'nothing to do') : '✕ ' + (j.error || 'failed'), !!j.ok); if (j.ok) setTimeout(sdRefresh, 1200);
    });
}

// Disable a book (plan §8, Redo §3.9): through the engine (wms-scalp 1.8.0 'disable'), which records when and how it
// was switched off (the enable check needs it). Flat → off at once. With rungs: (a) Close all, then disable the flat
// book; (b) cancel the take-profits — the rungs are yours; (c) leave them resting at the broker (tracker 6.2).
function sdDisableBook(bid) {
    var b = _sd.data.booksById[bid]; var open = sdOpenRungs(bid);
    var finish = function (done) { return function (j) { done(j.ok ? '✓ ' + ((j.notes || []).join(' · ') || 'disabled') : '✕ ' + (j.error || 'failed'), !!j.ok); if (j.ok) setTimeout(sdRefresh, 1200); }; };
    if (!open.length) {
        sdModal('Disable ' + b.display_name + '?', '<p>The book is flat: it stops at once and can be enabled again any time.</p>', 'Disable', async function (done) {
            finish(done)(await sdEngine({ action: 'disable', book_id: bid }));
        }, true);
        return;
    }
    var lots = open.reduce(function (n, r) { return n + Number(r.qty_lots); }, 0);
    var resting = open.filter(function (r) { return ScalpCalc.tpState(r) === 'green'; }).length;
    sdModal('Disable ' + b.display_name, '<p><b>' + open.length + ' rungs · ' + lots + ' lots open · ' + resting + ' take-profit(s) resting.</b> Choose:</p>'
        + '<label class="sd-opt"><input type="radio" name="sd-dis" value="a" checked> <b>(a) Exit all, then disable</b> — one confirmed exit of every rung now; disable the book here once it is flat.</label>'
        + '<label class="sd-opt"><input type="radio" name="sd-dis" value="b"> <b>(b) Cancel take-profits and disable</b> — the ' + resting + ' resting take-profit(s) are cancelled; the rungs stay open and are yours to manage. A take-profit that fills before its cancel is still booked.</label>'
        + '<label class="sd-opt"><input type="radio" name="sd-dis" value="c"> <b>(c) Do nothing and disable</b> — the take-profits keep resting at the broker until they fill or you cancel them; a fill is booked, nothing new is placed.</label>'
        + '<p class="sd-note">In (b) and (c) no roll runs for the book: on expiry the position is yours to roll or close. Enabling again checks the rungs against your own exits and the broker first.</p>',
        'Confirm', async function (done, host) {
            var opt = (host.querySelector('input[name="sd-dis"]:checked') || {}).value || 'a';
            var j = opt === 'a' ? await sdEngine({ action: 'close_all', book_id: bid }) : await sdEngine({ action: 'disable', book_id: bid, option: opt });
            if (opt === 'a') { done(j.ok ? '✓ Exit sent — ' + ((j.notes || []).join(' · ') || '') + ' Disable the book once it shows flat.' : '✕ ' + (j.error || 'failed'), !!j.ok); if (j.ok) setTimeout(sdRefresh, 1500); }
            else finish(done)(j);
        }, true);
}

// Enable a book (Redo §3.9, D8–D12; tracker 6.3): the engine's check first — per contract the rungs, your own exits
// booked in WMS since it was switched off, and the broker's position; then enable (rungs matched to your exits are
// closed against them, last in first out; the take-profits are placed at once).
function sdEnableBook(bid) {
    var b = _sd.data.booksById[bid];
    sdModal('Enable ' + b.display_name, '<div id="sd-enbody" class="sd-meta">Asking the engine for the check…</div>', 'Enable', async function (done) {
        var j = await sdEngine({ action: 'enable', book_id: bid });
        if (j.ok && j.enabled) done('✓ ' + ((j.notes || []).join(' · ') || 'enabled'), true);
        else done('✕ ' + (j.error || ((j.screen && j.screen.blocks || []).join(' · ')) || 'not enabled'), false);
        if (j.ok) setTimeout(sdRefresh, 1500);
    }, false, { wide: true, onOpen: async function (host) {
        var ok = host.querySelector('#sd-mok'); ok.disabled = true;
        var j = await sdEngine({ action: 'enable_check', book_id: bid });
        var body = host.querySelector('#sd-enbody'); if (!body) return;
        var sc = j && j.screen;
        if (!j.ok || !sc) { body.innerHTML = '<span class="sd-errmsg">✕ ' + sdEsc(j.error || 'no check') + '</span>'; return; }
        var h = sc.flat ? '<p>The book is flat — nothing to check.</p>'
            : sc.mode !== 'live' ? '<p>Paper book — no broker to check; its rungs are taken back as they are.</p>' : '';
        if ((sc.sections || []).length) {
            h += '<table class="sd-kv sd-kvw"><tr><td><b>Contract</b></td><td class="r"><b>Rungs · lots</b></td><td class="r"><b>Your exits in WMS</b></td><td class="r"><b>Broker holds</b></td><td class="r"><b>Rungs to close</b></td></tr>'
                + sc.sections.map(function (x) {
                    var ex = x.symbol ? (x.symbol.indexOf('MCX:') === 0 ? 'MCX' : 'NSE') : 'NSE';
                    return '<tr><td>' + sdEsc(String(x.symbol).replace(/^[A-Z]+:/, '')) + (x.expired ? ' <span class="sd-amber">expired</span>' : '') + '</td>'
                        + '<td class="r">' + x.rungs + ' · ' + x.lots + '</td>'
                        + '<td class="r">' + x.hand_lots + (x.hand_avg != null ? ' @ ' + sdPx(x.hand_avg, ex) : '') + '</td>'
                        + '<td class="r">' + (x.broker == null ? '?' : x.broker) + '</td>'
                        + '<td class="r">' + (x.close.length ? x.close.map(function (c) { return '#' + c.rung_no + ' @ ' + sdPx(c.price, ex); }).join(', ') : '-') + '</td></tr>';
                }).join('') + '</table>';
        }
        if (sc.since) h += '<p class="sd-note">Your exits counted from ' + sdEsc(sdDT(sc.since)) + ' (when the book was switched off). Rungs closed against them point at your own ledger row — no new row is written.</p>';
        h += '<ul class="sd-checks">' + (sc.blocks || []).map(function (t) { return '<li class="bad">✕ ' + sdEsc(t) + '</li>'; }).join('')
            + (sc.warnings || []).map(function (t) { return '<li>⚠ ' + sdEsc(t) + '</li>'; }).join('')
            + (sc.can_enable ? '<li class="ok">✓ Ready — enabling places the take-profits at once</li>' : '') + '</ul>';
        body.innerHTML = h;
        ok.disabled = !sc.can_enable;
    } });
}

// Roll now (Redo §3.6 step 6): the engine's own check screen first, then confirm.
async function sdRollNow(bid) {
    var b = _sd.data.booksById[bid];
    sdModal('Roll now — ' + b.display_name, '<div id="sd-rollbody" class="sd-meta">Asking the engine for the check screen…</div>', 'Roll', async function (done, host) {
        var n = Number((host.querySelector('#sd-rolln') || {}).value) || null;
        var j = await sdEngine({ action: 'roll_now', book_id: bid, n: n, confirm: true });
        done(j.ok ? '✓ ' + ((j.notes || []).join(' · ') || 'roll started') : '✕ ' + (j.error || 'failed'), !!j.ok); if (j.ok) setTimeout(sdRefresh, 1500);
    }, true, { onOpen: async function (host) {
        var ok = host.querySelector('#sd-mok'); ok.disabled = true;
        var j = await sdEngine({ action: 'roll_now', book_id: bid, confirm: false });
        var body = host.querySelector('#sd-rollbody'); if (!body) return;
        var sc = j && j.screen;
        if (!j.ok || !sc) { body.innerHTML = '<span class="sd-errmsg">✕ ' + sdEsc(j.error || 'no check screen') + '</span>'; return; }
        var blocked = (sc.checks || []).some(function (c) { return c.blocks && !c.pass; });
        var toS = String(sc.to || '-').replace(/^[A-Z]+:/, '');
        body.innerHTML = '<table class="sd-kv sd-kvw"><tr><td>From → to</td><td class="r">' + (sc.from ? sdEsc(String(sc.from).replace(/^[A-Z]+:/, '')) + ' → ' + sdEsc(toS)
                : 'nothing to roll — the book is on ' + sdEsc(toS)) + '</td></tr>'
            + '<tr><td>Rungs on the old contract</td><td class="r">' + (sc.rungs || []).length + ' · ' + (sc.lots || 0) + ' lots</td></tr>'
            + '<tr><td>Take-profits to cancel first</td><td class="r">' + (sc.resting_take_profits || 0) + '</td></tr>'
            + '<tr><td>How many rungs (oldest first)</td><td class="r"><input id="sd-rolln" type="number" min="1" max="' + Math.max(1, (sc.rungs || []).length) + '" value="' + Math.max(1, (sc.rungs || []).length) + '" style="width:70px"></td></tr></table>'
            + '<ul class="sd-checks">' + (sc.checks || []).map(function (c) { return '<li class="' + (c.pass ? 'ok' : 'bad') + '">' + (c.pass ? '✓' : '✕') + ' ' + sdEsc(c.check) + '</li>'; }).join('') + '</ul>'
            + (blocked ? '<p class="sd-errmsg">Blocked — see the failed check.</p>' : '');
        ok.disabled = blocked;
    } });
}

/** A read-only setting row — shown greyed with the reason it cannot be edited here. */
function sdRo(label, value, reason) {
    return '<div class="sd-fld lk"><label>' + sdEsc(label) + ' 🔒</label><input disabled value="' + sdEsc(value == null || value === '' ? '—' : value) + '"><div class="sd-hint">' + sdEsc(reason || '') + '</div></div>';
}
/** Any setting the form does not know yet is still shown (read-only), so nothing is hidden. */
function sdOtherSettings(obj, known, title) {
    var extra = Object.keys(obj || {}).filter(function (k) { return known.indexOf(k) < 0; });
    if (!extra.length) return '';
    return '<div class="sd-fg">' + title + '</div>' + extra.map(function (k) { var v = obj[k]; return sdRo(k.replace(/_/g, ' '), typeof v === 'object' ? JSON.stringify(v) : String(v), 'not editable in this form'); }).join('');
}
// Settings modals (plan §9.2, §9.3): sections, locked fields with the reason, a "Changes" box before Save.
function sdField(f, val, locked, reason) {
    var id = 'sd-f-' + f.path.replace(/\./g, '_'); var inp;
    if (f.kind === 'enum') inp = '<select id="' + id + '" ' + (locked ? 'disabled' : '') + '>' + f.opts.map(function (o) { return '<option ' + (String(val) === o ? 'selected' : '') + '>' + o + '</option>'; }).join('') + '</select>';
    else if (f.kind === 'select') inp = '<select id="' + id + '" ' + (locked ? 'disabled' : '') + '>' + f.opts.map(function (o) { return '<option value="' + sdEsc(o.v) + '" ' + (String(val) === String(o.v) ? 'selected' : '') + '>' + sdEsc(o.l) + '</option>'; }).join('') + '</select>';
    else if (f.kind === 'tags') inp = '<input id="' + id + '" value="' + sdEsc((val || []).join(', ')) + '" ' + (locked ? 'disabled' : '') + '>';
    else if (f.kind === 'bool') inp = '<select id="' + id + '" ' + (locked ? 'disabled' : '') + '><option value="true" ' + (val === true ? 'selected' : '') + '>yes</option><option value="false" ' + (val !== true ? 'selected' : '') + '>no</option></select>';
    else inp = '<input id="' + id + '" value="' + sdEsc(val == null ? '' : val) + '" ' + (locked ? 'disabled' : '') + '>';
    return '<div class="sd-fld ' + (locked ? 'lk' : '') + '"><label for="' + id + '">' + sdEsc(f.label) + (locked ? ' 🔒' : '') + '</label>' + inp
        + '<div class="sd-hint">' + sdEsc(locked ? reason : (f.hint || '')) + '</div></div>';
}
function sdReadField(host, f) {
    var el = host.querySelector('#sd-f-' + f.path.replace(/\./g, '_')); if (!el) return undefined;
    if (f.kind === 'tags') return (el.value || '').split(',').map(function (t) { return t.trim(); }).filter(Boolean);
    if (f.kind === 'select') return el.value;
    var raw = (el.value || '').replace(/,/g, '').trim();
    if (f.kind === 'bool') return raw === 'true';
    if (f.kind === 'num' || f.kind === 'int') return raw === '' ? null : Number(raw);
    return raw;
}
var SD_STRAT_FIELDS = [
    { sec: 'Instrument', path: 'underlying', label: 'Underlying', kind: 'text', lock: 'always', hint: '' },
    { sec: 'Instrument', path: 'direction', label: 'Direction', kind: 'enum', opts: ['long', 'short'], lock: 'open', hint: 'Long buys dips, sells rallies; short is the mirror' },
    { sec: 'Instrument', path: 'tick_size', label: 'Tick size', kind: 'num', lock: 'open', hint: 'Price step of the contract' },
    { sec: 'Grid', path: 'entry_interval', label: 'Entry interval', kind: 'num', lock: 'open', hint: 'Buy one more rung every this much the price falls' },
    { sec: 'Grid', path: 'target_interval', label: 'Target interval', kind: 'num', lock: 'open', hint: 'Sell each rung this much above its own fill' },
    { sec: 'Grid', path: 'band_lower', label: 'Band — lowest', kind: 'num', hint: 'Entry gate only; the next buy re-clamps at once' },
    { sec: 'Grid', path: 'band_upper', label: 'Band — highest', kind: 'num', hint: 'Entry gate only' },
    { sec: 'Grid', path: 'multiple_at_gap', label: 'Gap at the open: one rung per level', kind: 'bool', hint: 'No = just 1 rung on a gap at the open (entries only)' },
    { sec: 'Roll', path: 'roll_days_before', label: 'Trading days before expiry', kind: 'int', hint: 'Expiry day counts as day 1' },
    { sec: 'Roll', path: 'roll_time', label: 'Roll time (IST, HH:MM)', kind: 'text', hint: 'When on roll day the open rungs move' }
];
function sdStrategySettings(sid) {
    var s = _sd.data.stratById[sid]; var sp = s.params || {}; var open = sdStratOpen(sid).length;
    var reasonOpen = 'rungs are open — ' + open + ' rung' + (open === 1 ? '' : 's') + ' (Redo §3.9; tracker 11.4 would lift the interval lock)';
    var secs = {}; SD_STRAT_FIELDS.forEach(function (f) { (secs[f.sec] = secs[f.sec] || []).push(f); });
    var body = '<div class="sd-fg">Identity</div><div class="sd-fld"><label for="sd-f-dn">Display name</label><input id="sd-f-dn" value="' + sdEsc(s.display_name || '') + '"><div class="sd-hint"></div></div>'
        + '<div class="sd-fld lk"><label>Code 🔒</label><input value="' + sdEsc(s.code) + '" disabled><div class="sd-hint">never changes</div></div>'
        + sdRo('Family', 'Scalp', 'set when the strategy is created')
        + sdRo('Version', s.version, 'set by the build')
        + sdRo('Status', s.enabled ? 'enabled' : 'disabled', 'change from the ⋯ menu (Enable / Disable strategy)')
        + sdRo('Retired (hidden)', s.hidden ? 'yes' : 'no', 'change from the ⋯ menu');
    Object.keys(secs).forEach(function (k) {
        body += '<div class="sd-fg">' + k + '</div>' + secs[k].map(function (f) {
            var locked = f.lock === 'always' || (f.lock === 'open' && open > 0);
            return sdField(f, sp[f.path], locked, f.lock === 'always' ? 'set when the strategy is created' : reasonOpen);
        }).join('');
    });
    body += '<div class="sd-fg">Engine rules</div>' + sdRo('Instrument type', sp.instrument_type || 'future', 'set when the strategy is created')
        + sdRo('Take-profit must rest at the broker', s.requires_resting_stop ? 'yes' : 'no', 'engine rule — not a setting');
    body += sdOtherSettings(sp, SD_STRAT_FIELDS.map(function (f) { return f.path; }).concat(['instrument_type']), 'Other settings');
    body += '<div class="sd-chg" id="sd-chg">No changes.</div>';
    sdModal('Strategy settings — ' + (s.display_name || s.code), body, 'Save', async function (done, host) {
        var params = JSON.parse(JSON.stringify(sp)); var patch = {};
        SD_STRAT_FIELDS.forEach(function (f) { if (f.lock === 'always' || (f.lock === 'open' && open)) return; var v = sdReadField(host, f); if (v !== undefined) params[f.path] = v; });
        if (JSON.stringify(params) !== JSON.stringify(sp)) patch.params = params;
        var dn = host.querySelector('#sd-f-dn').value.trim(); if (!dn) { done('✕ Display name cannot be blank', false); return; }
        if (dn !== s.display_name) patch.display_name = dn;
        if (!Object.keys(patch).length) { done('Nothing changed', true); return; }
        var r = await sdPatch('at2_strategy', sid, patch);
        done(r.ok ? '✓ Saved — re-read from the database' : '✕ Refused by the database — nothing saved: ' + r.error, r.ok); if (r.ok) sdRefresh();
    }, false, { wide: true, confirmDiscard: true, onOpen: function (host) { sdGridAssist(host, function () { return sp.underlying; }); sdWatchChanges(host, function () {
        var out = []; var dn = host.querySelector('#sd-f-dn').value.trim(); if (dn !== (s.display_name || '')) out.push('Display name: ' + (s.display_name || '') + ' → ' + dn);
        SD_STRAT_FIELDS.forEach(function (f) { var v = sdReadField(host, f); if (v !== undefined && String(v) !== String(sp[f.path] == null ? '' : sp[f.path])) out.push(f.label + ': ' + (sp[f.path] == null ? '—' : sp[f.path]) + ' → ' + v); });
        return out;
    }); } });
}
var SD_BOOK_FIELDS = [
    { sec: 'Account and contract', path: 'trader_id', col: true, label: 'Trader', kind: 'select', lock: 'open', hint: 'Whose name new trades are booked under' },
    { sec: 'Sizing', path: 'exposure_factor', col: true, label: 'Lots per rung', kind: 'int', hint: 'New rungs only — each open rung keeps its own lots' },
    { sec: 'Sizing', path: 'exposure_factor_short', col: true, label: 'Lots per rung (short)', kind: 'int', lock: 'long', hint: 'Used when the strategy is short' },
    { sec: 'Sizing', path: 'lot_cap', col: true, label: 'Lot cap', kind: 'int', hint: 'Entry gate only — most lots the book may hold (both contracts on roll day)' },
    { sec: 'Take-profits', path: 'scalp.tp_window', label: 'Window (how many rest)', kind: 'int', hint: 'The resting set is matched at once (the engine is poked)' },
    { sec: 'Safety', path: 'scalp.paused', label: 'Paused', kind: 'bool', hint: 'Entries stop; take-profits keep working' },
    { sec: 'Safety', path: 'scalp.roll_enabled', label: 'Roll switch', kind: 'bool', hint: 'Roll the open rungs automatically on roll day' },
    { sec: 'Safety', path: 'scalp.in_ban', label: 'In F&O ban', kind: 'bool', hint: 'No entries, no roll while set' },
    { sec: 'Ledger', path: 'transaction_tags', col: true, label: 'Ledger tags (comma-separated)', kind: 'tags', hint: 'Tags on the ledger rows of new trades' }
];
function sdBookVal(b, f) { if (f.col) return b[f.path]; var st = (b.params && b.params.scalp) || {}; var k = f.path.split('.')[1]; var v = st[k]; if (v == null && k === 'tp_window') v = 5; return v; }
function sdBookSettings(bid) {
    var b = _sd.data.booksById[bid]; var ct = b.contract || {}; var open = sdOpenRungs(bid).length;
    var lockR = open ? 'rungs are open — ' + open + ' (Redo §3.9)' : 'set when the book is created';
    var body = '<div class="sd-fg">Identity</div><div class="sd-fld"><label for="sd-f-dn">Display name</label><input id="sd-f-dn" value="' + sdEsc(b.display_name || '') + '"><div class="sd-hint"></div></div>'
        + '<div class="sd-fg">Account and contract</div>'
        + '<div class="sd-fld lk"><label>Trading account 🔒</label><input disabled value="' + sdEsc(b.account ? b.account.investor + ' › ' + b.account.broker : '-') + '"><div class="sd-hint">' + sdEsc(lockR) + '</div></div>'
        + '<div class="sd-fld lk"><label>Mode 🔒</label><input disabled value="' + sdEsc(b.mode) + '"><div class="sd-hint">' + sdEsc(lockR) + '</div></div>'
        + '<div class="sd-fld lk"><label>Contract 🔒</label><input disabled value="' + sdEsc(String(ct.symbol || '-').replace(/^[A-Z]+:/, '')) + '"><div class="sd-hint">moved only by the roll · lot ' + sdInt(ct.lot_size) + '</div></div>';
    var strat = _sd.data.stratById[b.strategy_id] || {}; var isShort = String((strat.params || {}).direction || 'long').toLowerCase() === 'short';
    var invs = ((window.wmsRefData && wmsRefData.investors) || []).map(function (i) { return { v: i.id, l: i.name }; });
    if (b.trader_id && !invs.some(function (o) { return o.v === b.trader_id; })) invs.unshift({ v: b.trader_id, l: b.account && b.trader_id === b.investor_id ? b.account.investor : b.trader_id });
    function bookLocked(f) { return (f.lock === 'open' && open > 0) || (f.lock === 'long' && !isShort); }
    function bookReason(f) { return f.lock === 'long' ? 'the strategy is long — this applies to short books only' : 'rungs are open — ' + open + ' (exits of open rungs are booked under this trader)'; }
    var sec = 'Account and contract';
    SD_BOOK_FIELDS.forEach(function (f) {
        if (f.sec !== sec) { sec = f.sec; body += '<div class="sd-fg">' + sec + '</div>'; }
        if (f.kind === 'select') f.opts = invs;
        body += sdField(f, sdBookVal(b, f), bookLocked(f), bookReason(f));
    });
    body += '<div class="sd-fg">Identity and status</div>' + sdRo('Strategy', strat.display_name || strat.code, 'a book belongs to one strategy')
        + sdRo('Status', b.enabled ? 'enabled' : 'disabled', 'change from the ⋯ menu (Enable / Disable)')
        + sdRo('Retired (hidden)', b.hidden ? 'yes' : 'no', 'change from the ⋯ menu')
        + '<div class="sd-fg">Set by the engine</div>' + sdRo('Next buy', sdPx(b.next_entry_level, ct.exchange || sdExch(ct.symbol)), 'moved by the engine after every fill')
        + sdRo('Last engine poke', b.armed_at ? sdDT(b.armed_at) : '', 'set by the engine');
    body += sdOtherSettings((b.params && b.params.scalp) || {}, SD_BOOK_FIELDS.filter(function (f) { return !f.col; }).map(function (f) { return f.path.split('.')[1]; }), 'Other settings');
    body += '<div class="sd-chg" id="sd-chg">No changes.</div>';
    sdModal('Book settings — ' + b.display_name, body, 'Save', async function (done, host) {
        var patch = {}; var sw = {};
        SD_BOOK_FIELDS.forEach(function (f) {
            if (bookLocked(f)) return;
            var v = sdReadField(host, f); if (v === undefined || String(v) === String(sdBookVal(b, f) == null ? '' : sdBookVal(b, f))) return;
            if (f.col) patch[f.path] = v; else sw[f.path.split('.')[1]] = v;
        });
        if ('tp_window' in sw && !(Number.isInteger(sw.tp_window) && sw.tp_window >= 1 && sw.tp_window <= 50)) { done('✕ Window must be a whole number from 1 to 50', false); return; }
        var dn = host.querySelector('#sd-f-dn').value.trim(); if (!dn) { done('✕ Display name cannot be blank', false); return; }
        if (dn !== b.display_name) patch.display_name = dn;
        if (!Object.keys(patch).length && !Object.keys(sw).length) { done('Nothing changed', true); return; }
        var r = { ok: true };
        if (Object.keys(sw).length) r = await sdBookSwitches(bid, sw);
        if (r.ok && Object.keys(patch).length) r = await sdPatch('at2_book', bid, patch);
        done(r.ok ? '✓ Saved — re-read from the database' : '✕ Refused by the database — ' + r.error, r.ok); if (r.ok) sdRefresh();
    }, false, { wide: true, confirmDiscard: true, onOpen: function (host) { sdWatchChanges(host, function () {
        var out = []; var dn = host.querySelector('#sd-f-dn').value.trim(); if (dn !== (b.display_name || '')) out.push('Display name: ' + b.display_name + ' → ' + dn);
        SD_BOOK_FIELDS.forEach(function (f) { if (bookLocked(f)) return; var v = sdReadField(host, f); var o = sdBookVal(b, f); if (v !== undefined && String(v) !== String(o == null ? '' : o)) {
            var nm = function (x) { return f.kind === 'select' ? ((f.opts.filter(function (q) { return q.v === x; })[0] || {}).l || x) : (Array.isArray(x) ? x.join(', ') : x); };
            out.push(f.label + ': ' + (o == null ? '—' : nm(o)) + ' → ' + nm(v)); } });
        return out;
    }); } });
}
function sdWatchChanges(host, diff) {
    function upd() { var c = host.querySelector('#sd-chg'); var l = diff(); if (c) c.innerHTML = l.length ? '<b>Changes</b><br>' + l.map(sdEsc).join('<br>') : 'No changes.'; }
    host.querySelectorAll('input,select').forEach(function (i) { i.addEventListener('input', upd); i.addEventListener('change', upd); });
}

// Chase settings: view-only in this build (plan §8; editing = tracker 6.4).
async function sdChaseModal() {
    sdModal('Chase settings — SCALP-ENTRY and SCALP-ROLL', '<div id="sd-chasebody" class="sd-meta">Loading…</div><p class="sd-note">View-only in this build. A change makes a new version (Placement rule 4) — today through a reviewed migration; editing here comes with tracker 6.4.</p>', null, null, false, { wide: true, onOpen: async function (host) {
        var body = host.querySelector('#sd-chasebody');
        try {
            var rows = await sdGet('wms_chase_rule_sets', 'select=*&name=like.SCALP*&order=name,version.desc');
            var latest = {}; rows.forEach(function (r) { if (!latest[r.name]) latest[r.name] = r; });
            var names = Object.keys(latest); if (!names.length) { body.innerHTML = 'No SCALP rule sets found.'; return; }
            var keys = Object.keys(latest[names[0]]).filter(function (k) { return ['id', 'name', 'created_at', 'updated_at'].indexOf(k) < 0; });
            var lab = { strategy: 'Strategy', kind: 'Order type', rest_buffer: 'Resting price buffer', rest_buffer_unit: 'Buffer unit', clock_start: 'Wait clock starts when',
                wait_s: 'Wait before chasing (s)', after_wait: 'After the wait', step: 'Chase step', step_unit: 'Step unit', step_growth: 'Step growth (×)',
                chase_every_s: 'Chase every (s)', alert_at_pct: 'Alert after moving (%)', max_chase_pct: 'Stop chasing after (%)', gap_wait_s: 'Wait on a gap (s)',
                stale_price_s: 'Price counts as stale after (s)', note: 'Note', created_by: 'Created by' };
            body.innerHTML = '<table class="sd-tbl" style="width:100%"><thead><tr><th>Setting</th>' + names.map(function (n) { return '<th>' + sdEsc(n) + ' v' + sdEsc(latest[n].version) + '</th>'; }).join('') + '</tr></thead><tbody>'
                + keys.filter(function (k) { return k !== 'version' && !(k === 'created_by' && names.every(function (n) { return latest[n][k] == null; })); }).map(function (k) { return '<tr><td>' + sdEsc(lab[k] || k.replace(/_/g, ' ')) + '</td>' + names.map(function (n) { var v = latest[n][k]; return '<td>' + sdEsc(typeof v === 'object' ? JSON.stringify(v) : v) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>';
        } catch (e) { body.innerHTML = '<span class="sd-errmsg">✕ ' + sdEsc(e.message) + '</span>'; }
    } });
}

// New strategy / New book (plan §9.4): the SAME pop-up and field list as the settings pop-ups (your call, 13-Dec) —
// one form to learn, no drift. Created OFF; the database's refusal is shown verbatim.

/** Futures underlyings from the contract master (loaded app-wide): underlying → exchange, lot size, front-month contract. */
function sdUnderlyings() {
    var today = ScalpCalc.istDate(Date.now()); var out = {};
    ((window.wmsRefData && wmsRefData.securitiesNfo) || []).forEach(function (c) {
        if (!c || !/FUT$/.test(String(c.symbol)) || !c.underlying_symbol || String(c.expiry_date) < today) return;
        var u = String(c.underlying_symbol).toUpperCase(); var cur = out[u];
        if (!cur || String(c.expiry_date) < String(cur.expiry_date)) out[u] = c;
    });
    return out;
}
/** Grid helper for the strategy pop-ups (your call, 13-Dec): the underlying's price now (live, else last close) and,
 *  beside each grid field, what the number means against that price — so the grid can be worked out in the form. */
function sdGridAssist(host, getUnderlying) {
    var unds = sdUnderlyings(); var priceCache = {}; var cur = null;
    var anchor = host.querySelector('#sd-f-entry_interval'); if (!anchor) return;
    // the price sits on the Grid heading line itself (your call, 13-Dec), not as a row of its own
    var head = [].slice.call(host.querySelectorAll('.sd-fg')).filter(function (g) { return g.textContent.trim() === 'Grid'; })[0];
    if (head) head.innerHTML = 'Grid <span class="sd-gpv" id="sd-gpv"></span> <span class="sd-gph" id="sd-gph">pick the underlying to see its price</span>';
    function sdMarketOpen(ex) { var b = (_sd.data.books || []).filter(function (x) { return x.contract && (x.contract.exchange || sdExch(x.contract.symbol)) === ex; })[0]; return !!(b && b.contract.market_open); }
    var hintEls = {}; ['entry_interval', 'target_interval', 'band_lower', 'band_upper', 'tick_size'].forEach(function (k) {
        var el = host.querySelector('#sd-f-' + k); if (el) hintEls[k] = { el: el.closest('.sd-fld').querySelector('.sd-hint'), base: el.closest('.sd-fld').querySelector('.sd-hint').textContent };
    });
    async function priceOf(c) {
        if (c.symbol in priceCache) return priceCache[c.symbol];
        var lp = window.wmsLivePrices || {}; var rec = lp[String(c.symbol).replace(/^[A-Z]+:/, '')] || lp[c.symbol];
        var out = null;
        if (rec && typeof rec.lp === 'number' && rec.lp > 0 && !rec._saved) out = { px: rec.lp, how: 'live' };
        if (!out && typeof window.fyersCall === 'function') {   // the app's own Fyers quote call (as the Watchlist) — last traded price
            try {
                var fk = /^[A-Z]+:/.test(c.symbol) ? c.symbol : ((c.exchange || 'NSE') + ':' + c.symbol);
                var dq = await window.fyersCall({ action: 'quotes', symbols: [fk], lean: true });
                var it = dq && dq.d && dq.d[0] && dq.d[0].v; if (it && it.lp > 0) out = { px: Number(it.lp), how: sdMarketOpen(c.exchange || sdExch(c.symbol)) ? 'live' : 'last traded' };
            } catch (e) { /* fall back to the last close */ }
        }
        if (!out) {
            var q = await sdGet('market_prices', 'select=close,price_date&resolution=eq.LC&external_symbol=eq.' + encodeURIComponent(c.symbol) + '&order=price_date.desc&limit=1').catch(function () { return []; });
            if (q[0] && Number(q[0].close) > 0) out = { px: Number(q[0].close), how: 'last close ' + sdD(q[0].price_date) };
        }
        priceCache[c.symbol] = out; return out;
    }
    function num(k) { var e = host.querySelector('#sd-f-' + k); var v = e ? Number(String(e.value).replace(/,/g, '')) : NaN; return isFinite(v) && e.value !== '' ? v : null; }
    function pct(x) { return (x >= 0 ? '+' : '') + (x * 100).toFixed(2) + '%'; }
    async function update() {
        var u = String(getUnderlying() || '').trim().toUpperCase(); var c = unds[u];
        var v = host.querySelector('#sd-gpv'), h = host.querySelector('#sd-gph');
        if (!v || !h) return;
        if (!c) { cur = null; v.textContent = ''; h.textContent = u ? 'No open futures contract for ' + u : 'Pick the underlying to see its price'; Object.keys(hintEls).forEach(function (k) { hintEls[k].el.textContent = hintEls[k].base; }); return; }
        var ex = c.exchange || sdExch(c.symbol); var p = await priceOf(c); cur = { c: c, p: p, ex: ex };
        v.textContent = p ? 'price ' + sdPx(p.px, ex) : 'no recent price';
        h.textContent = '· ' + String(c.symbol).replace(/^[A-Z]+:/, '') + ' · exp ' + sdD(c.expiry_date) + ' · lot ' + sdInt(c.lot_size) + (p ? ' · ' + p.how : '');
        var P = p && p.px, lot = Number(c.lot_size) || 1;
        function set(k, txt) { if (hintEls[k]) hintEls[k].el.textContent = hintEls[k].base + (txt ? ' — ' + txt : ''); }
        var e = num('entry_interval'), t = num('target_interval'), lo = num('band_lower'), hi = num('band_upper');
        set('entry_interval', P && e ? (e / P * 100).toFixed(2) + '% of the price · ₹' + sdInt(e * lot) + ' per lot per step' : '');
        set('target_interval', P && t ? pct(t / P) + ' · ₹' + sdInt(t * lot) + ' gross per lot' : '');
        set('band_lower', P && lo ? pct(lo / P - 1) + ' from the price' + (P && e ? ' · ' + Math.floor((P - lo) / e) + ' levels below' : '') : '');
        set('band_upper', P && hi ? pct(hi / P - 1) + ' from the price' : '');
        set('tick_size', ex === 'MCX' ? 'MCX default 1' : 'NSE F&O default 0.05');
    }
    host.querySelectorAll('input,select').forEach(function (i) { i.addEventListener('input', update); i.addEventListener('change', update); });
    update();
    return { unds: unds };
}
var SD_NEW_STRAT_DEFAULTS = { direction: 'long', multiple_at_gap: true, roll_days_before: 3, roll_time: '15:00', instrument_type: 'future' };
async function sdNewStrategy() {
    var fam = await sdGet('at2_strategy_family', 'select=id,code&code=eq.SCALP').catch(function () { return []; });
    if (!fam.length) { sdToast('Scalp family not found', 'error'); return; }
    var sp = Object.assign({}, SD_NEW_STRAT_DEFAULTS);
    var secs = {}; SD_STRAT_FIELDS.forEach(function (f) { (secs[f.sec] = secs[f.sec] || []).push(f); });
    var body = '<div class="sd-fg">Identity</div>'
        + '<div class="sd-fld"><label for="sd-f-dn">Display name</label><input id="sd-f-dn" placeholder="Scalp CRUDEOIL"><div class="sd-hint">What every screen calls it — editable later</div></div>'
        + '<div class="sd-fld"><label for="sd-f-code">Code</label><input id="sd-f-code" placeholder="scalp_crudeoil"><div class="sd-hint">Lower case, digits and _ only — can never change</div></div>'
        + sdRo('Family', 'Scalp', 'the Scalp engine runs it') + sdRo('Version', '1', 'set by the build') + sdRo('Status', 'disabled', 'created OFF — enable from the ⋯ menu');
    Object.keys(secs).forEach(function (k) {
        body += '<div class="sd-fg">' + k + '</div>' + secs[k].map(function (f) {
            var ff = f.path === 'underlying' ? Object.assign({}, f, { hint: 'The contract master’s underlying, e.g. GOLDM, RELIANCE' }) : f;
            return sdField(ff, sp[f.path], false, '');
        }).join('');
    });
    body += '<div class="sd-fg">Engine rules</div>' + sdRo('Instrument type', 'future', 'Scalp trades futures only') + sdRo('Take-profit must rest at the broker', 'yes', 'engine rule — not a setting');
    body += '<div class="sd-chg" id="sd-chg">Fill in the fields — the database checks them on Create.</div>';
    sdModal('New strategy', body, 'Create (off)', async function (done, host) {
        var code = host.querySelector('#sd-f-code').value.trim(), dn = host.querySelector('#sd-f-dn').value.trim();
        if (!/^[a-z0-9_]+$/.test(code)) { done('✕ Code: lower case letters, digits and _ only', false); return; }
        if (!dn) { done('✕ Display name is required', false); return; }
        var params = Object.assign({}, SD_NEW_STRAT_DEFAULTS);
        SD_STRAT_FIELDS.forEach(function (f) { var v = sdReadField(host, f); if (v !== undefined && v !== '' && v !== null) params[f.path] = v; });
        var miss = ['underlying', 'entry_interval', 'target_interval', 'band_lower', 'band_upper', 'tick_size'].filter(function (k) { return params[k] == null || params[k] === ''; });
        if (miss.length) { done('✕ Missing: ' + miss.join(', ').replace(/_/g, ' '), false); return; }
        params.underlying = String(params.underlying).toUpperCase();
        var r = await fetch(SUPABASE_URL + '/rest/v1/at2_strategy', { method: 'POST', headers: wmsHeaders({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }),
            body: JSON.stringify({ family_id: fam[0].id, code: code, display_name: dn, version: '1', params: params, enabled: false }) });
        var txt = await r.text();
        done(r.ok ? '✓ Created (off) — add a book from its ⋯ menu' : '✕ Refused by the database — nothing created: ' + txt.slice(0, 400), r.ok); if (r.ok) sdRefresh();
    }, false, { wide: true, confirmDiscard: true, onOpen: function (host) {
        // underlying: searchable list of the futures underlyings in the contract master
        var ul = host.querySelector('#sd-f-underlying'); var unds = sdUnderlyings();
        var dl = document.createElement('datalist'); dl.id = 'sd-ul-list';
        dl.innerHTML = Object.keys(unds).sort().map(function (u) { var c = unds[u]; return '<option value="' + sdEsc(u) + '">' + sdEsc(u + ' · ' + (c.exchange || sdExch(c.symbol)) + ' · lot ' + c.lot_size) + '</option>'; }).join('');
        ul.setAttribute('list', 'sd-ul-list'); ul.setAttribute('autocomplete', 'off'); ul.placeholder = 'type to search — e.g. GOLDM'; ul.parentNode.appendChild(dl);
        // tick size: MCX 1, NSE F&O 0.05 — filled in until you type your own
        var tk = host.querySelector('#sd-f-tick_size'); var tickAuto = true;
        tk.addEventListener('input', function () { tickAuto = false; });
        ul.addEventListener('input', function () { var c = unds[String(ul.value).trim().toUpperCase()]; if (c && tickAuto) { tk.value = (c.exchange || sdExch(c.symbol)) === 'MCX' ? 1 : 0.05; tk.dispatchEvent(new Event('change')); } });
        sdGridAssist(host, function () { return ul.value; });
        sdWatchChanges(host, function () {
        // duplicate-settings warning (plan §9.4): same grid as an existing strategy
        var cur = {}; SD_STRAT_FIELDS.forEach(function (f) { var v = sdReadField(host, f); cur[f.path] = v; });
        var same = (_sd.data.strategies || []).filter(function (x) { var q = x.params || {}; return SD_STRAT_FIELDS.every(function (f) { return String(q[f.path] == null ? '' : q[f.path]) === String(cur[f.path] == null ? '' : cur[f.path]); }); });
        return same.length ? ['⚠ Same settings as ' + same.map(function (x) { return x.code; }).join(', ') + ' — saving is still allowed'] : [];
    }); } });
}
async function sdNewBook(sid) {
    var s = _sd.data.stratById[sid]; var sp = s.params || {};
    var today = ScalpCalc.istDate(Date.now());
    var res = await Promise.all([
        sdGet('investor_broker_accounts', 'select=id,investor_id,broker_id,margin_rate,is_active,api_auto_login&is_active=eq.true&api_auto_login=eq.true').catch(function () { return []; }),
        sdGet('securities_nfo', 'select=id,symbol,lot_size,expiry_date,exchange&underlying_symbol=eq.' + encodeURIComponent(sp.underlying || '') + '&symbol=like.*FUT&expiry_date=gte.' + today + '&order=expiry_date').catch(function () { return []; })
    ]);
    var ibas = res[0], cts = res[1];
    var R = window.wmsRefData || {}; var invName = {}, brkName = {};
    (R.investors || []).forEach(function (i) { invName[i.id] = i.name; }); (R.brokers || []).forEach(function (b) { brkName[b.id] = b.name; });
    // Trading accounts: only those with live trading on (daily auto-login in Master Data) — owner 13-Dec: today Veins › Fyers and Veins › MOSL
    var acctOpts = ibas.map(function (a) { return { v: a.id, l: (invName[a.investor_id] || a.investor_id) + ' › ' + (brkName[a.broker_id] || a.broker_id) }; }).sort(function (a, b) { return a.l.localeCompare(b.l); });
    var ctOpts = cts.map(function (c) { return { v: c.id, l: String(c.symbol).replace(/^[A-Z]+:/, '') + ' · exp ' + sdD(c.expiry_date) + ' · lot ' + c.lot_size }; });
    if (!acctOpts.length || !ctOpts.length) { sdModal('New book — ' + s.display_name, '<p>' + (!acctOpts.length ? 'No trading account with live trading on (Master Data › daily auto-login).' : 'No open futures contract found for ' + sdEsc(sp.underlying || '?') + '.') + '</p>'); return; }
    var isShort = String(sp.direction || 'long').toLowerCase() === 'short';
    var invs = (R.investors || []).map(function (i) { return { v: i.id, l: i.name }; });
    var CREATE = [
        { sec: 'Account and contract', path: 'iba', label: 'Trading account', kind: 'select', opts: acctOpts, hint: 'Accounts with live trading on only (daily auto-login in Master Data)' },
        { sec: 'Account and contract', path: 'mode', label: 'Mode', kind: 'select', opts: [{ v: 'paper', l: 'paper — simulated' }, { v: 'live', l: 'live — real orders' }], hint: 'Cannot change while rungs are open' },
        { sec: 'Account and contract', path: 'ct', label: 'Contract', kind: 'select', opts: ctOpts, hint: 'Moved only by the roll after this' }
    ];
    var sib = (_sd.data.books || []).filter(function (x) { return x.strategy_id === sid && x.account; })[0];   // default: the account its other books use
    var defIba = sib ? (acctOpts.filter(function (o) { return o.v === sib.account.iba_id; })[0] || acctOpts[0]).v : acctOpts[0].v;
    var defaults = { iba: defIba, mode: 'paper', ct: ctOpts[0].v, trader_id: '', exposure_factor: 1, exposure_factor_short: 1, lot_cap: 5, 'scalp.tp_window': 5, 'scalp.paused': false, 'scalp.roll_enabled': true, 'scalp.in_ban': false, transaction_tags: ['scalp'] };
    var body = '<div class="sd-fg">Identity</div><div class="sd-fld"><label for="sd-f-dn">Display name</label><input id="sd-f-dn" placeholder="' + sdEsc(s.display_name) + ' · Veins · paper"><div class="sd-hint">Leave blank to build one from the account and mode</div></div>'
        + sdRo('Strategy', s.display_name || s.code, 'a book belongs to one strategy') + sdRo('Status', 'disabled', 'created OFF — enable from the ⋯ menu');
    var sec = null;
    CREATE.concat(SD_BOOK_FIELDS).forEach(function (f) {
        if (f.sec !== sec) { sec = f.sec; body += '<div class="sd-fg">' + sec + '</div>'; }
        var ff = f; if (f.path === 'trader_id') ff = Object.assign({}, f, { opts: [{ v: '', l: '— the account holder —' }].concat(invs) });
        var locked = f.path === 'exposure_factor_short' && !isShort;
        body += sdField(ff, defaults[f.path], locked, 'the strategy is long — this applies to short books only');
    });
    body += '<div class="sd-chg" id="sd-chg"></div>';
    function val(host, path) { var f = CREATE.concat(SD_BOOK_FIELDS).filter(function (x) { return x.path === path; })[0]; return sdReadField(host, f); }
    sdModal('New book — ' + (s.display_name || s.code), body, 'Create (off)', async function (done, host) {
        var a = ibas.filter(function (x) { return x.id === val(host, 'iba'); })[0];
        var mode = val(host, 'mode'), ctId = val(host, 'ct');
        var ef = val(host, 'exposure_factor'), cap = val(host, 'lot_cap'), win = val(host, 'scalp.tp_window');
        if (!(Number.isInteger(ef) && ef >= 1) || !(Number.isInteger(cap) && cap >= ef)) { done('✕ Lots per rung must be a whole number ≥ 1, and the lot cap at least that', false); return; }
        if (!(Number.isInteger(win) && win >= 1 && win <= 50)) { done('✕ Window must be a whole number from 1 to 50', false); return; }
        var dn = host.querySelector('#sd-f-dn').value.trim() || ((s.display_name || s.code) + ' · ' + String(invName[a.investor_id] || '').split(' ')[0] + ' · ' + mode);
        var row = { strategy_id: sid, mode: mode, investor_id: a.investor_id, broker_id: a.broker_id, trader_id: val(host, 'trader_id') || a.investor_id,
            display_name: dn, exposure_factor: ef, exposure_factor_short: isShort ? (val(host, 'exposure_factor_short') || ef) : ef, lot_cap: cap,
            params: { scalp: { tp_window: win, roll_enabled: val(host, 'scalp.roll_enabled'), in_ban: val(host, 'scalp.in_ban'), paused: val(host, 'scalp.paused') } },
            transaction_tags: val(host, 'transaction_tags'), enabled: false, operating_security_id: ctId };
        var r = await fetch(SUPABASE_URL + '/rest/v1/at2_book', { method: 'POST', headers: wmsHeaders({ 'Content-Type': 'application/json', 'Prefer': 'return=representation' }), body: JSON.stringify(row) });
        var txt = await r.text();
        done(r.ok ? '✓ Created (off) — enable it from its ⋯ menu' : '✕ Refused by the database — nothing created: ' + txt.slice(0, 400), r.ok); if (r.ok) sdRefresh();
    }, false, { wide: true, confirmDiscard: true, onOpen: function (host) {
        // margin at the lot cap (plan §9.4): lot cap × lot size × last close × the account's margin rate
        var cache = {};
        async function preview() {
            var box = host.querySelector('#sd-chg'); if (!box) return;
            var c = cts.filter(function (x) { return x.id === val(host, 'ct'); })[0]; var a = ibas.filter(function (x) { return x.id === val(host, 'iba'); })[0];
            if (!c || !a) { box.textContent = ''; return; }
            if (!(c.symbol in cache)) {
                var lp = window.wmsLivePrices && window.wmsLivePrices[c.symbol];
                var lp2 = window.wmsLivePrices && window.wmsLivePrices[String(c.symbol).replace(/^[A-Z]+:/, '')]; if (lp2 && !lp2._saved) lp = lp2; var px = lp && !lp._saved && typeof lp.lp === 'number' && lp.lp > 0 ? lp.lp : null;
                if (!px) { var q = await sdGet('market_prices', 'select=close&resolution=eq.LC&external_symbol=eq.' + encodeURIComponent(c.symbol) + '&order=price_date.desc&limit=1').catch(function () { return []; }); px = q[0] && Number(q[0].close); }
                cache[c.symbol] = px || null;
            }
            var p = cache[c.symbol]; var cap = val(host, 'lot_cap') || 0; var rate = Number(a.margin_rate) || 0;
            box.innerHTML = p ? '<b>At the lot cap</b><br>Exposure ≈ ' + sdInt(cap) + ' lots × ' + sdInt(c.lot_size) + ' × ' + sdPx(p, c.exchange || sdExch(c.symbol)) + ' = ' + sdAmt(cap * c.lot_size * p)
                + ' · margin at ' + rate + '% ≈ ' + sdAmt(cap * c.lot_size * p * rate / 100) + ' <small>(' + sdUnitCaption() + ')</small>' : 'No recent price for this contract — margin preview not available.';
        }
        host.querySelectorAll('input,select').forEach(function (i) { i.addEventListener('change', preview); i.addEventListener('input', preview); });
        preview();
    } });
}

// ── unit change (F4) and price cycles: automation.js calls these ──────────
function scalpDashOnUnitChange() { if (sdActive() && _sd.data) sdRenderAll(); }
window.scalpDashOpen = scalpDashOpen;
window.scalpDashOnPrices = scalpDashOnPrices;
window.scalpDashOnUnitChange = scalpDashOnUnitChange;

// ── styles (scoped "sd-"; the app's light look, as the plan's mock-ups) ────
function sdInjectStyles() {
    if (document.getElementById('sd-styles')) return;
    var css = [
        '#sd-root{--k-mut:#64748b;--k-line:#e2e8f0;--k-blue:#1d4ed8;--k-grn:#059669;--k-red:#dc2626;--k-amb:#b45309;font-size:12px;color:#1a202c;font-variant-numeric:tabular-nums;max-width:100%}',
        '#sd-root .sd-sp{flex:1}',
        '#sd-root table,.sd-mback table{min-width:0}#sd-root .sd-pt{min-width:900px}.sd-mback .sd-pt{min-width:0}',
        '.sd-head{display:flex;align-items:center;gap:14px;padding:4px 0 8px}.sd-head h2{margin:0;font-size:18px}',
        '.sd-pages{display:flex;gap:2px}.sd-pagebtn{border:0;background:none;padding:6px 12px;border-radius:7px;font-weight:600;color:var(--k-mut);cursor:pointer;font-size:12.5px}.sd-pagebtn.on{background:#e8efff;color:var(--k-blue)}',
        '.sd-ver{font-size:10px;color:#94a3b8}',
        '.sd-btn{display:inline-flex;align-items:center;gap:4px;border:1px solid #cbd5e1;background:#fff;border-radius:6px;padding:3px 9px;font-size:11px;font-weight:600;color:#334155;cursor:pointer;white-space:nowrap}.sd-btn:disabled{opacity:.5;cursor:default}',
        '.sd-btn.sd-primary{background:var(--k-blue);border-color:var(--k-blue);color:#fff}.sd-btn.sd-danger{background:var(--k-red);border-color:var(--k-red);color:#fff}',
        '.sd-status{display:flex;gap:6px;flex-wrap:wrap;align-items:center;background:#fbfcfe;border:1px solid var(--k-line);border-radius:9px;padding:5px 8px;margin-bottom:8px}',
        '.sd-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--k-line);background:#fff;border-radius:999px;padding:2px 8px;font-size:10.5px;color:#334155;white-space:nowrap}',
        '.sd-chip-live{background:#d1fae5;border-color:#a7e3c4;color:#065f46;font-weight:700}.sd-chip-paper{background:#fef3c7;border-color:#f6d98a;color:#92400e;font-weight:700}',
        '.sd-chip-amber{background:#fef3c7;border-color:#f6d98a;color:var(--k-amb);font-weight:600}.sd-chip-crit{background:#fee2e2;border-color:#fca5a5;color:var(--k-red);font-weight:700}.sd-chip-xs{padding:0 6px;font-size:9.5px}',
        '.sd-click{cursor:pointer}.sd-dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:var(--k-grn);flex:none}.sd-dot.a{background:#f59e0b}.sd-dot.r{background:var(--k-red)}.sd-dot.o{background:#cbd5e1}',
        '.sd-xm{position:absolute;right:0;top:calc(100% + 6px);z-index:30;width:320px;background:#fff;border:1px solid #e2e8f0;border-radius:10px;box-shadow:0 12px 32px rgba(15,23,42,.16),0 2px 6px rgba(15,23,42,.06);padding:6px;font-family:inherit}.sd-xh{display:flex;align-items:baseline;justify-content:space-between;padding:6px 8px 8px;border-bottom:1px solid #eef2f6;margin-bottom:4px;font-size:12px;font-weight:700;color:#0f172a}.sd-xh small{font-weight:500;font-size:10.5px;color:#94a3b8}.sd-xg{padding:8px 8px 3px;font-size:9.5px;font-weight:700;letter-spacing:.07em;text-transform:uppercase;color:#94a3b8}.sd-xi{display:flex;align-items:center;gap:10px;width:100%;padding:7px 8px;border:0;background:none;border-radius:7px;cursor:pointer;text-align:left;font:inherit;color:#0f172a}.sd-xi:hover:not(:disabled){background:#f1f5f9}.sd-xi:hover:not(:disabled) .sd-xic{background:#d1fae5}.sd-xi:disabled{opacity:.45;cursor:default}.sd-xic{flex:0 0 28px;height:28px;display:flex;align-items:center;justify-content:center;background:#f0fdf4;border-radius:6px}.sd-xt{flex:1;min-width:0;display:flex;flex-direction:column;line-height:1.25}.sd-xt b{font-size:12px;font-weight:600}.sd-xt small{font-size:10.5px;color:#64748b;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sd-xn{font-size:10.5px;color:#475569;background:#f1f5f9;border-radius:10px;padding:1px 7px;white-space:nowrap;font-variant-numeric:tabular-nums}.sd-btn.on{border-color:#1e3a8a;color:#1e3a8a}',
        '.sd-pin{position:sticky;top:-16px;z-index:6;background:#f9fafb;margin:-16px 0 0;padding:16px 0 6px;box-shadow:0 4px 8px -6px rgba(15,23,42,.18)}',
        '.sd-fbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;background:#fff;border:1px solid var(--k-line);border-radius:9px;padding:6px 10px}',
        '.sd-fl{font-size:9.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--k-mut);font-weight:700}',
        '.sd-seg{display:inline-flex;border:1px solid #cbd5e1;border-radius:7px;overflow:hidden}.sd-seg span{padding:3px 8px;font-weight:600;color:#475569;border-right:1px solid #e2e8f0;cursor:pointer}.sd-seg span:last-child{border-right:0}.sd-seg span.on{background:var(--k-blue);color:#fff}',
        '.sd-seg-s span{padding:2px 7px;font-size:10.5px}',
        '.sd-ddwrap{position:relative}.sd-dd{border:1.5px solid #e2e8f0;border-radius:20px;padding:3px 10px;background:#fff;font-weight:600;font-size:11px;color:#718096;cursor:pointer}.sd-dd.on{border-color:#667eea;color:#667eea}.sd-dd:after{content:" ▾"}',
        '.sd-pop{position:absolute;z-index:20;top:28px;left:0;background:#fff;border:1px solid #e2e8f0;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.1);padding:6px;display:flex;flex-wrap:wrap;gap:5px;min-width:180px}',
        '.sd-wp{padding:3px 10px;border-radius:20px;border:1.5px solid #e2e8f0;font-size:11px;font-weight:600;color:#718096;background:#fff;cursor:pointer}.sd-wp:hover{border-color:#667eea;color:#667eea}',
        '.sd-custom{display:flex;gap:4px;align-items:center;width:100%}.sd-custom input{font-size:11px}',
        '.sd-pf.filter-group{display:inline-flex;flex-direction:row;align-items:center;gap:5px;border:1px solid #e2e8f0;border-radius:6px;padding:2px 6px;background:#fff}',
        '.sd-pf .filter-selected-tags,.sd-pf .clear-link{display:none}.sd-pf .filter-header label{font-size:9.5px;text-transform:uppercase;letter-spacing:.05em;color:#4a5568;font-weight:700;margin:0}',
        '.sd-pf .filter-search-container{position:relative}.sd-pf .filter-search-input{width:108px;border:0;padding:2px 4px}.sd-pf-s .filter-search-input{width:120px;font-size:10.5px}',
        '.sd-pf .wms-pill-dropdown{min-width:220px;z-index:30}.sd-pf-on .filter-search-input::placeholder{color:#334155;font-weight:600}',
        '.sd-caption{font-size:10.5px;color:var(--k-mut);margin-left:auto}',
        '.sd-views{display:flex;align-items:center;gap:8px;margin:8px 0 0;border-bottom:1px solid #e2e8f0}.sd-views .tr-view-tabs-container{flex:1}.sd-dirty{color:#f59e0b;font-size:10.5px;font-weight:700}',
        '.sd-tiles{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:8px;margin-top:10px}',
        '.sd-tile{background:#fff;border:1px solid var(--k-line);border-radius:9px;padding:8px 9px 7px;min-width:0}.sd-tile.open{border-top:3px solid #64748b}.sd-tile.perf{border-top:3px solid var(--k-blue)}',
        '.sd-tl{font-size:9.5px;text-transform:uppercase;letter-spacing:.04em;color:var(--k-mut);font-weight:700;display:flex;justify-content:space-between}.sd-i{cursor:help}',
        '.sd-tv{font-size:17px;font-weight:800;margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.sd-ts.two{white-space:normal;line-height:1.35}.sd-ts{font-size:10px;color:var(--k-mut);margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
        '.sd-spark{display:block;width:100%;height:16px;margin-top:3px}',
        '.sd-pos{color:var(--k-grn)}.sd-neg{color:var(--k-red)}.sd-amber{color:var(--k-amb);font-weight:600}.sd-fa{color:#94a3b8}',
        '.sd-card{overflow:hidden;background:#fff;border:1px solid var(--k-line);border-radius:9px;padding:8px 10px;margin-top:8px;min-width:0}',
        '.sd-ch{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.sd-ch b{font-size:12px}.sd-ch small{color:var(--k-mut);font-size:10.5px}.sd-tog{cursor:pointer;color:var(--k-mut);width:12px}',
        '.sd-chart{margin-top:6px}.sd-svg{display:block;width:100%;height:auto}.sd-ax{font-size:10px;fill:#64748b}',
        '.sd-c4grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.sd-c4grid .sd-card{margin-top:8px}',
        '.sd-snap{display:grid;grid-template-columns:.85fr 1.15fr;gap:10px;align-items:center;margin-top:6px}.sd-snap>*{min-width:0}.sd-grid{display:block;width:100%;height:auto}',
        '.sd-c4t td{padding:4px 5px}.sd-c4t td:first-child{white-space:nowrap}.sd-c4t td.r{white-space:nowrap}.sd-c4t tr.sd-tot td{border-top:1px solid #cbd5e1;font-weight:600}.sd-c4t small{font-weight:500;font-size:10px;color:#64748b}.sd-lotbar{height:6px;background:#e2e8f0;border-radius:3px;overflow:hidden}.sd-lotbar i{display:block;height:100%;background:#1d4ed8}.sd-rung{cursor:help}.sd-rung:hover line{stroke-width:5}.sd-pop-r{right:0;left:auto;min-width:190px;flex-direction:column;align-items:stretch;gap:4px}.sd-pophd{font-size:9.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--k-mut);font-weight:700;padding:6px 8px 2px}.sd-tile.net{border-top:3px solid #0f172a;background:#f8fafc}.sd-fg .sd-gpv{margin-left:10px;font-weight:700;font-size:12px;color:#1d4ed8;text-transform:none;letter-spacing:0}.sd-fg .sd-gph{font-weight:500;font-size:10.5px;color:#64748b;text-transform:none;letter-spacing:0}.sd-tag-amber{background:#fef3c7;color:#92400e;border-radius:4px;padding:0 5px;font-weight:700}',
        '.sd-kv{width:100%;border-collapse:collapse;table-layout:fixed;font-size:11.5px}.sd-kv td{padding:4px 5px;border-bottom:1px solid #eef2f6}.sd-kv td:first-child{width:50%;white-space:nowrap}.sd-kv td.r{text-align:right;white-space:nowrap}.sd-kv small{color:var(--k-mut)}.sd-kvw td.r{white-space:normal}.sd-kvw td:first-child{width:42%}',
        '.sd-flag{font-size:9.5px;font-weight:700;border-radius:4px;padding:1px 5px;background:#f1f5f9;color:#475569;white-space:nowrap}.sd-flag.on{background:#d1fae5;color:#065f46}.sd-flag.a{background:#fef3c7;color:var(--k-amb)}',
        '.sd-exp{font-size:10.5px;color:#475569;font-weight:600}.sd-exp.amber{color:var(--k-amb);background:#fef3c7;border-radius:4px;padding:0 5px}',
        '.sd-ltp{display:inline-block;background:#d1fae5;color:#065f46;font-weight:800;border-radius:4px;padding:0 5px}',
        '.sd-grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px}',
        '.sd-hist{display:grid;gap:4px;margin-top:4px}.sd-hrow{display:grid;grid-template-columns:60px 1fr 30px;gap:6px;align-items:center;font-size:11px}.sd-hbar{background:#eef2f6;border-radius:4px;height:9px;overflow:hidden}.sd-hbar i{display:block;height:100%;background:#94a3b8}',
        '.sd-sech{display:flex;align-items:center;gap:8px;margin:14px 0 6px;flex-wrap:wrap}.sd-sech b{font-size:13px}.sd-sech small{color:var(--k-mut)}',
        '.sd-legend{font-size:10.5px;color:var(--k-mut);display:inline-flex;gap:5px;align-items:center}',
        '.sd-tblwrap{overflow-x:auto;border:1px solid var(--k-line);border-radius:9px;background:#fff}',
        '.sd-tbl{width:100%;border-collapse:collapse;font-size:11.5px}.sd-tbl td{padding:5px 7px;border-bottom:1px solid #eef2f6;vertical-align:top}.sd-tbl .r{text-align:right}.sd-tbl .c{text-align:center}',
        '.sd-pt{table-layout:fixed}.sd-pt th{background:#1e3a8a;color:#fff;font-size:10px;text-transform:uppercase;letter-spacing:.03em;font-weight:600;padding:5px 7px;line-height:1.25;vertical-align:middle;text-align:left}.sd-pt th.r{text-align:right}',
        '.sd-pt tr.sd-bk td{background:#e8edf5;font-weight:700;border-top:1px solid #cbd5e1;cursor:pointer}.sd-pt tr.sd-rg td{background:#fff;font-size:11px;font-weight:400}.sd-pt tr.sd-rg td:first-child{padding-left:22px;color:#475569}',
        '.sd-pt tr.sd-tot td{font-weight:800;border-top:2px solid #1e3a8a;background:#f8fafc}.sd-pt col.nc{width:auto}',
        '.sd-sub{font-size:10px;color:var(--k-mut);font-weight:500;margin-top:1px}.sd-car{display:inline-block;width:12px;color:var(--k-mut)}',
        '.sd-side{font-size:9.5px;font-weight:800;padding:1px 6px;border-radius:4px;background:#d1fae5;color:#065f46}.sd-side.short{background:#fee2e2;color:#991b1b}',
        '.sd-sd{display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--k-grn);vertical-align:-1px}.sd-sd.a{background:#f59e0b}.sd-sd.r{background:var(--k-red)}',
        '.sd-x{display:inline-flex;width:14px;height:14px;align-items:center;justify-content:center;font-weight:800;color:var(--k-red);cursor:pointer}',
        '.sd-empty{padding:14px;color:var(--k-mut);text-align:center}.sd-meta{color:var(--k-mut)}.sd-note{font-size:10.5px;color:var(--k-mut);margin:6px 0}',
        '.sd-error{background:#fee2e2;border:1px solid #fca5a5;color:#7f1d1d;border-radius:8px;padding:10px;margin:8px 0}',
        '.sd-chipx{cursor:pointer;color:var(--k-blue);font-weight:600}',
        '.sd-tabs{display:flex;gap:4px;border-bottom:1px solid var(--k-line);margin-bottom:8px}.sd-tab{border:0;background:none;padding:6px 10px;font-weight:600;color:var(--k-mut);cursor:pointer;border-bottom:2px solid transparent}.sd-tab.on{color:var(--k-blue);border-bottom-color:var(--k-blue)}',
        '.sd-h4{margin:12px 0 6px;font-size:12.5px}.sd-wrap{white-space:normal;word-break:break-word}.sd-mono{font-family:ui-monospace,monospace;font-size:10.5px}.sd-dim td{color:#94a3b8}',
        '.sd-small{font-size:11px}',
        '.sd-ctlhead{display:flex;align-items:center;gap:8px;margin-bottom:4px}.sd-ctlhead small{color:var(--k-mut)}',
        '.sd-scard{background:#fff;border:1px solid var(--k-line);border-radius:10px;margin-top:10px;overflow:hidden}',
        '.sd-shead{display:flex;align-items:center;gap:10px;padding:9px 12px;background:#1e3a8a;color:#fff;border-bottom:1px solid #1e3a8a}.sd-sn{font-size:13.5px}.sd-shead .sd-code{color:#c7d2fe;background:rgba(255,255,255,.1);border-color:transparent}.sd-shead .sd-flag{background:rgba(255,255,255,.15);color:#fff;border-color:transparent}.sd-shead .sd-ib{background:rgba(255,255,255,.12);border-color:rgba(255,255,255,.25);color:#fff}.sd-shead .sd-ib:hover{background:rgba(255,255,255,.25)}.sd-shead .sd-ib.on{background:#fbbf24;color:#1e3a8a}.sd-shead[data-sid]{cursor:pointer;user-select:none}.sd-chev{display:inline-block;font-size:11px;color:#c7d2fe;transition:transform .15s}.sd-scard.closed .sd-chev{transform:rotate(-90deg)}.sd-scard.closed>:not(.sd-shead){display:none}.sd-scard.closed .sd-shead{border-bottom:0}.sd-skv{display:flex;flex-wrap:wrap;gap:4px 16px;margin-left:10px;font-size:12px;color:#c7d2fe}.sd-skv b{color:#fff;font-weight:600}',
        '.sd-code{font-size:10px;background:#f1f5f9;color:var(--k-mut);border-radius:4px;padding:1px 5px}',
        '.sd-kvl{display:flex;gap:14px;padding:6px 12px;background:#f8fafc;border-bottom:1px solid var(--k-line);font-size:11px;color:#334155;flex-wrap:wrap}',
        '.sd-brow{display:grid;grid-template-columns:14px 210px 170px 80px 80px 70px 90px minmax(0,1fr) 84px;gap:8px;align-items:center;padding:7px 12px;border-bottom:1px solid #eef2f6}.sd-brow .r{text-align:right}',
        '.sd-bh{font-size:9.5px;text-transform:uppercase;letter-spacing:.04em;color:#334155;font-weight:700;background:#e8edf5;border-bottom:1px solid #cbd5e1;padding:5px 12px;line-height:1.25}',
        '.sd-bact{display:flex;gap:4px;justify-content:flex-end}',
        '.sd-ib{display:inline-flex;width:24px;height:22px;align-items:center;justify-content:center;border:1px solid #cbd5e1;background:#fff;border-radius:6px;cursor:pointer;font-size:12px}.sd-ib:hover{border-color:var(--k-blue)}.sd-ib.on{background:#fef3c7;border-color:#f6d98a}',
        '.sd-menu{position:absolute;z-index:1000;background:#fff;border:1px solid var(--k-line);border-radius:8px;box-shadow:0 8px 24px rgba(15,23,42,.18);padding:4px;width:200px;font-size:12px}',
        '.sd-menu div{padding:6px 9px;border-radius:5px;font-weight:600;color:#334155;cursor:pointer}.sd-menu div:hover{background:#e8efff}.sd-menu div.dz{color:var(--k-red)}.sd-menu div.off{color:#cbd5e1;cursor:not-allowed;background:none}',
        '.sd-mback{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:2000;display:flex;align-items:flex-start;justify-content:center;padding-top:60px}',
        '.sd-modal{background:#fff;border-radius:12px;box-shadow:0 20px 60px rgba(15,23,42,.35);width:min(520px,94vw);max-height:84vh;display:flex;flex-direction:column;font-size:12px}.sd-modal.wide{width:min(760px,94vw)}',
        '.sd-mh{display:flex;align-items:center;gap:8px;padding:12px 16px;border-bottom:1px solid var(--k-line)}.sd-mh b{font-size:14px}.sd-mx{cursor:pointer;color:var(--k-mut)}',
        '.sd-mb{padding:12px 16px;overflow:auto}.sd-mmsg{padding:0 16px}.sd-mf{display:flex;gap:8px;justify-content:flex-end;padding:10px 16px;border-top:1px solid var(--k-line)}',
        '.sd-okmsg{color:#065f46;font-weight:600}.sd-errmsg{color:var(--k-red);font-weight:600;white-space:pre-wrap}',
        '.sd-fg{font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#475569;font-weight:800;margin:10px 0 4px;border-bottom:1px solid var(--k-line);padding-bottom:3px}',
        '.sd-fld{display:grid;grid-template-columns:190px 170px 1fr;gap:10px;align-items:start;padding:4px 0}.sd-fld label{font-weight:600;color:#334155;padding-top:4px}',
        '.sd-fld input,.sd-fld select{border:1px solid #cbd5e1;border-radius:6px;padding:4px 8px;font-weight:600;font-size:12px;width:100%;box-sizing:border-box}',
        '.sd-fld.lk input,.sd-fld.lk select{background:#f1f5f9;border-style:dashed;color:var(--k-mut)}.sd-hint{font-size:10.5px;color:var(--k-mut);padding-top:4px}',
        '.sd-chg{margin-top:10px;border:1px solid #c7d7fe;background:#f5f8ff;border-radius:8px;padding:7px 10px;font-size:11px}',
        '.sd-opt{display:block;padding:6px 0}.sd-opt.off{color:#94a3b8}.sd-checks{list-style:none;padding:0;margin:8px 0}.sd-checks li.ok{color:#065f46}.sd-checks li.bad{color:var(--k-red);font-weight:700}',
        '@media (max-width:1100px){.sd-tiles{grid-template-columns:repeat(4,minmax(0,1fr))}.sd-c4grid,.sd-grid2{grid-template-columns:1fr}.sd-brow{grid-template-columns:14px 1.6fr 1.4fr .6fr .7fr .6fr .8fr 1.4fr 84px}}'
    ].join('\n');
    var viewCss = '.tr-view-tabs-container{display:flex;gap:2px;overflow-x:auto;scrollbar-width:none}.tr-view-tabs-container::-webkit-scrollbar{display:none}'
        + '.tr-view-tab{padding:5px 10px;font-size:11.5px;color:#718096;cursor:pointer;border-bottom:2px solid transparent;white-space:nowrap;display:inline-flex;gap:4px;align-items:center}'
        + '.tr-view-tab:hover{color:#4a5568;background:#edf2f7}.tr-view-tab.active{color:#667eea;border-bottom-color:#667eea;font-weight:600}.tr-view-tab .tr-tab-star{color:#eab308;font-size:11px}'
        + '.tr-view-tab .tr-tab-close{opacity:0;font-size:10px;color:#a0aec0}.tr-view-tab:hover .tr-tab-close{opacity:1}.tr-view-tab .tr-tab-close:hover{color:#dc2626}'
        + '.tr-view-tabs-actions{display:flex;gap:4px;align-items:center}'
        + '.tr-vta-btn{padding:3px 8px;font-size:11px;border:1px solid #e2e8f0;border-radius:5px;background:#fff;color:#718096;cursor:pointer;white-space:nowrap}.tr-vta-btn:hover{border-color:#667eea;color:#667eea}.tr-vta-btn:disabled{opacity:.4;cursor:not-allowed}'
        + '.tr-more-dropdown{position:absolute;right:0;top:26px;background:#fff;border:1px solid #e2e8f0;border-radius:6px;box-shadow:0 4px 12px rgba(0,0,0,.1);min-width:220px;z-index:30;padding:4px}'
        + '.tr-more-item{display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:4px;cursor:pointer;font-size:11.5px}.tr-more-item:hover{background:#f0f4ff}.tr-more-item.active{background:#eef2ff;font-weight:600;color:#667eea}'
        + '.tr-more-item .tr-more-name{flex:1}.tr-more-item .tr-more-badge{font-size:10px;color:#a0aec0}.tr-more-item .tr-more-actions{display:flex;gap:2px;opacity:0}.tr-more-item:hover .tr-more-actions{opacity:1}'
        + '.tr-more-action-btn{border:0;background:none;cursor:pointer;color:#a0aec0;font-size:11px;padding:1px 4px;border-radius:3px}.tr-more-action-btn:hover{background:#edf2f7;color:#4a5568}.tr-more-action-btn.danger:hover{background:#fef2f2;color:#dc2626}'
        + '.tr-more-drag-handle{cursor:grab;color:transparent;font-size:11px}.tr-more-item:hover .tr-more-drag-handle{color:#a0aec0}.tr-more-divider{border-top:1px solid #e2e8f0;margin:4px 0}'
        + '.tr-save-prompt{display:none;align-items:center;gap:4px}.tr-save-prompt.show{display:inline-flex}.tr-save-prompt input{padding:3px 6px;font-size:11px;border:1px solid #e2e8f0;border-radius:4px;width:140px;outline:none}';
    var st = document.createElement('style'); st.id = 'sd-styles'; st.textContent = css + '\n' + viewCss;
    document.head.appendChild(st);
}
