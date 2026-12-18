// ============================================================================
// m-scalp.js — PHONE LAYER: Auto Trading › Scalp (Scalp Dashboard Plan v2 §10, phone plan final 16-Dec-2026).
// ----------------------------------------------------------------------------
// Loaded ONLY on phones (app.html WMS_PHONE gate); the desktop never downloads it.
//
// HOW IT STAYS IDENTICAL TO THE DESKTOP
// • The desktop Scalp dashboard (scalp-dash.js) still loads and reads the data exactly as before — on the
//   phone it is hidden. This file draws the same data for a small screen with the SAME functions:
//   the figures come from scalp-calc.js (ScalpCalc) and the desktop's own helpers (sdFiltered, sdOpenShown,
//   sdRange, sdLtp, sdGridSvg, sdLineChart). It works out no figure of its own.
// • Saved views: the desktop's view manager (_sd.vm) — the phone only offers a drop-down of the same views.
// • Actions (Q9 a): close a rung / close all, Run now, pause / resume, settings — the desktop's own
//   pop-ups (sdCloseModal, sdRunNow, sdPauseBook, sdPauseStrategy, sdStrategySettings, sdBookSettings),
//   shown full screen. Creating, rolling, disabling and retiring stay on the desktop.
// • No Activity screen (owner 16-Dec): the alerts chip shows the open-alert count.
// • Refresh: the app-wide 🔄 / F5 (Control Center) re-reads the Scalp data and keeps you on the screen
//   (app.html wmsRefreshActiveModule) — no refresh button of its own (owner 16-Dec).
// Hooks in only through public globals (loadModule, autoSwitchFamily, sdRenderAll, scalpDashOnPrices).
// ============================================================================
(function () {
    var KEY = 'wms.scalpPhone.v1';
    var MSC = { tab: 'dash', prev: 'dash', bookId: null, viewId: null, fold: {}, timer: null, last: 0 };
    try { var s0 = JSON.parse(localStorage.getItem(KEY) || '{}'); ['tab', 'bookId', 'viewId', 'fold'].forEach(function (k) { if (s0[k] != null) MSC[k] = s0[k]; }); } catch (e) { /* defaults */ }
    if (MSC.tab === 'book' && !MSC.bookId) MSC.tab = 'dash';
    function save() { try { localStorage.setItem(KEY, JSON.stringify({ tab: MSC.tab, bookId: MSC.bookId, viewId: MSC.viewId, fold: MSC.fold })); } catch (e) {} }

    function byId(id) { return document.getElementById(id); }
    function q(sel, root) { return (root || document).querySelector(sel); }
    function ready() { return typeof _sd !== 'undefined' && _sd.data && typeof ScalpCalc !== 'undefined' && typeof sdLtp === 'function'; }
    function esc(s) { return sdEsc(s); }
    function plain(h) { return String(h).replace(/<[^>]+>/g, ''); }
    function day(iso) { return iso ? sdDT(iso).slice(0, 6) : '-'; }            // '14-Dec'
    var UPRIGHT = window.matchMedia('screen and (orientation: portrait) and (min-width: 601px) and (max-width: 699px)');
    function wide() { return UPRIGHT.matches; }   // Duo opened upright: one pane, cards as the desktop's (chart + details) (owner 18-Dec)
    function dot(st) { return st ? '<i class="sd-sd ' + (st === 'amber' ? 'a' : st === 'red' ? 'r' : '') + '"></i>' : ''; }
    function chev(k, deflt) { var shut = MSC.fold[k] == null ? !!deflt : MSC.fold[k]; return { shut: shut, ch: shut ? '▸' : '▾' }; }

    // ── shared pieces ─────────────────────────────────────────────────────────
    function header(title, back) {
        var d = _sd.data;
        var open = (d.alerts || []).filter(function (a) { return !a.resolved_at && a.severity !== 'info'; });
        var crit = open.filter(function (a) { return a.severity === 'critical'; }).length;
        var mk = {};
        (d.books || []).forEach(function (b) { if (b.contract) { var x = b.contract.exchange || sdExch(b.contract.symbol); mk[x] = mk[x] || !!b.contract.market_open; } });
        var chips = Object.keys(mk).sort().map(function (x) { return '<span class="msc-chip"><i class="msc-dot ' + (mk[x] ? 'g' : 'o') + '"></i>' + x + ' ' + (mk[x] ? 'open' : 'closed') + '</span>'; }).join('');
        return '<div class="msc-head"><div class="msc-hrow">'
            + '<button type="button" class="msc-back" data-msc="' + (back || 'leave') + '" aria-label="Back">‹</button>'
            + '<span class="msc-title">' + title + '</span>'
            + '<span class="msc-chip ' + (_sdUi.mode === 'live' ? 'live' : 'paper') + '">● ' + _sdUi.mode.toUpperCase() + '</span>'
            + '</div>'
            + '<div class="msc-hrow msc-chips"><span class="msc-chip ' + (crit ? 'crit' : open.length ? 'warn' : '') + '">'
            + (open.length ? (crit ? '⛔ ' : '⚠ ') + open.length + ' open alert' + (open.length > 1 ? 's' : '') : '✓ 0 alerts') + '</span>' + chips + '</div></div>';
    }
    function viewPicker() {
        var vm = _sd.vm; var views = (vm && vm.views) || [];
        if (!views.length) return '';
        return '<label class="msc-view"><span>View</span><select data-msc-view="1">' + views.map(function (v) {
            return '<option value="' + esc(v.id) + '"' + (v.id === vm.activeViewId ? ' selected' : '') + '>' + esc(v.name) + '</option>';
        }).join('') + '</select></label>';
    }
    function bnav() {
        var t = MSC.tab === 'book' ? MSC.prev : MSC.tab;
        return '<nav class="mau-bnav msc-bnav">' + [['dash', '📊', 'Dashboard'], ['books', '📒', 'Books'], ['controls', '🎛️', 'Controls']].map(function (x) {
            return '<button type="button" class="mau-bitem' + (t === x[0] ? ' active' : '') + '" data-msc-tab="' + x[0] + '"><span class="mau-bico">' + x[1] + '</span>' + x[2] + '</button>';
        }).join('') + '</nav>';
    }
    function bookFacts(b) {
        var d = _sd.data; var s = d.stratById[b.strategy_id] || {}; var ct = b.contract || {};
        var exch = ct.exchange || sdExch(ct.symbol); var ltp = sdLtp();
        var g = ScalpCalc.gridSnapshot(s, [b], d.rungs, ltp, d.lastClose);
        var px = ct.symbol ? ScalpCalc.priceOf(ct.symbol, ltp, d.lastClose) : { price: 0, live: false };
        var rs = (d.rungs || []).filter(function (r) { return r.book_id === b.id; });
        var real = ScalpCalc.realised(rs, sdRange(), d.booksById);
        var rd = ScalpCalc.rollDay(ct.expiry, s.params && s.params.roll_days_before, ct.open_days);
        var tps = rs.filter(ScalpCalc.isOpen).map(ScalpCalc.tpState);
        return { s: s, ct: ct, exch: exch, g: g, px: px, real: real, rd: rd, worst: ScalpCalc.worstTp(tps), rs: rs };
    }
    function tradingBooks(inView) {
        var d = _sd.data;
        return (d.books || []).filter(function (b) {
            var s = d.stratById[b.strategy_id]; var hasOpen = (d.rungs || []).some(function (r) { return r.book_id === b.id && ScalpCalc.isOpen(r); });
            if (inView && !sdBookShown(b)) return false;
            return hasOpen || (b.enabled && !b.hidden && s && !s.hidden);
        });
    }

    // ── Dashboard ─────────────────────────────────────────────────────────────
    function dash() {
        var d = _sd.data;
        var real = ScalpCalc.realised(sdFiltered(), sdRange(), d.booksById);
        var ob = ScalpCalc.openBook(sdOpenShown(), sdLtp(), d.lastClose, d.booksById);
        var h = viewPicker()
            + '<div class="msc-card msc-net"><span>Realised <b>' + sdMoney(real.net) + '</b></span><span>+ Unrealised <b>' + sdMoney(ob.unrealised) + '</b></span>'
            + '<span class="msc-netv">= Net MTM <b>' + sdMoney(real.net + ob.unrealised) + '</b></span>'
            + (ob.priced ? '' : '<small>some at last close</small>') + '</div>';
        var books = tradingBooks(true);
        if (!books.length) h += '<div class="msc-card msc-empty">No books in this view.</div>';
        books.forEach(function (b) {
            var f = bookFacts(b); var c = chev('b:' + b.id); var net = f.real.net + f.g.unrealised;
            h += '<div class="msc-card' + (wide() ? ' msc-open' : '') + '"' + (wide() ? ' data-msc-book="' + b.id + '"' : '') + '><div class="msc-ctop"><span class="msc-tog" data-msc-fold="b:' + b.id + '">' + c.ch + '</span>'
                + '<span class="msc-name" data-msc-book="' + b.id + '">' + esc((f.s.display_name || b.display_name)) + ' <span class="msc-mut">›</span></span>'
                + '<span class="msc-flex"></span>' + dot(f.worst) + '<span class="msc-mut">' + f.g.lotsUsed + ' of ' + f.g.lotCap + ' lots</span>'
                + (c.shut ? ' · ' + sdMoney(net) : '') + '</div>';
            if (!c.shut && wide()) {
                h += snap(f);
            } else if (!c.shut) {
                h += sdGridSvg(f.s, f.g, f.px.price, f.exch)
                    + '<div class="msc-r"><span class="msc-mut">' + (f.ct.expiry ? 'exp ' + sdD(f.ct.expiry) + ' · rolls ' + sdD(f.rd) : '')
                    + (f.g.capPrice != null ? ' · cap at ' + sdPx(f.g.capPrice, f.exch) : '') + '</span>'
                    + '<span>' + sdMoney(net) + '</span></div>';
            }
            h += '</div>';
        });
        var c1 = chev('c1');
        h += '<div class="msc-card"><div class="msc-ctop"><span class="msc-tog" data-msc-fold="c1">' + c1.ch + '</span><span class="msc-name">Cumulative P&amp;L</span>'
            + '<span class="msc-flex"></span><span class="msc-mut">' + esc(sdRangeLabel()) + '</span></div>';
        if (!c1.shut) {
            var rg = sdRange();
            var series = ScalpCalc.mtmSeries(sdFiltered(), d.closes, sdLtp(), d.booksById)
                .filter(function (p) { return rg.from == null || ScalpCalc.istDayStart(p.date) + 86399999 >= rg.from; });
            h += sdLineChart(series) + '<div class="msc-mut msc-small">— realised · - - marked to market · ' + esc(sdUnitCaption()) + '</div>';
        }
        return h + '</div>';
    }

    // Duo upright: the desktop's strategy card (C4) for one book — the grid picture beside its details (scalp-dash.js sdRenderC4).
    function snap(f) {
        var g = f.g, exch = f.exch, left = g.rungsLeft;
        var pct = g.lotCap ? Math.min(100, g.lotsUsed / g.lotCap * 100) : 0;
        var capTxt = g.capPrice != null ? sdPx(g.capPrice, exch) : (left === 0 ? '— (cap reached)' : '— (buys blocked)');
        var rows = [
            ['Lots used', '<b>' + g.lotsUsed + ' of ' + g.lotCap + '</b> · ' + (left === 0 ? '<span class="msc-amber">0 left</span>' : '<b>' + left + ' left</b>')],
            ['<div class="msc-lotbar"><i style="width:' + pct.toFixed(0) + '%"></i></div>', null],
            ['Cap reached at', capTxt],
            ['Exp · margin now', sdAmt(g.exposureNow) + ' / ' + sdAmt(g.marginNow)],
            ['Exp · margin @ cap', '<b>' + sdAmt(g.exposureCap) + ' / ' + sdAmt(g.marginCap) + '</b>'],
            ['Expiry · roll', f.ct.expiry ? sdD(f.ct.expiry) + ' · ' + sdD(f.rd) : '-']
        ];
        return '<div class="msc-snap">' + sdGridSvg(f.s, g, f.px.price, exch) + '<table class="msc-kv">'
            + rows.map(function (r) { return r[1] == null ? '<tr><td colspan="2">' + r[0] + '</td></tr>' : '<tr><td>' + r[0] + '</td><td class="r">' + r[1] + '</td></tr>'; }).join('')
            + '<tr class="msc-ktot"><td>Net P&amp;L<br><small>realised + unrealised</small></td><td class="r">' + sdMoney(f.real.net) + ' + ' + sdMoney(g.unrealised)
            + ' = <b>' + sdMoney(f.real.net + g.unrealised) + '</b></td></tr></table></div>';
    }

    // ── Books (list) ──────────────────────────────────────────────────────────
    function booksList() {
        var books = tradingBooks(false);
        if (!books.length) return '<div class="msc-card msc-empty">No ' + _sdUi.mode + ' books.</div>';
        return books.map(function (b) {
            var f = bookFacts(b); var open = f.rs.filter(ScalpCalc.isOpen);
            return '<div class="msc-card msc-blist" data-msc-book="' + b.id + '"><div class="msc-ctop"><span class="msc-name">' + esc(b.display_name) + '</span><span class="msc-flex"></span>'
                + dot(f.worst) + '<span class="msc-mut">›</span></div>'
                + '<div class="msc-r"><span class="msc-mut">' + esc(String(f.ct.symbol || '-').replace(/^[A-Z]+:/, '')) + ' · ' + f.g.lotsUsed + ' of ' + f.g.lotCap + ' lots · ' + open.length + ' rungs</span>'
                + '<span>' + sdMoney(f.real.net + f.g.unrealised) + '</span></div></div>';
        }).join('');
    }

    // ── Book (detail) ─────────────────────────────────────────────────────────
    function book(bid) {
        var d = _sd.data; var b = d.booksById[bid];
        if (!b) return '<div class="msc-card msc-empty">Pick a book.</div>';
        var f = bookFacts(b); var ltp = sdLtp(); var now = Date.now();
        var nb = Number(b.next_entry_level) || null; var dist = (nb && f.px.price) ? (nb - f.px.price) / f.px.price * 100 : null;
        var acc = b.account ? (b.account.investor || '').replace(/ Pvt Ltd| Private Limited/, '') + ' › ' + (b.account.broker || '').replace(/ Securities/, '') : '';
        var h = '<div class="msc-sub">' + esc(acc) + ' · ' + esc(String(f.ct.symbol || '-').replace(/^[A-Z]+:/, ''))
            + (f.ct.expiry ? ' · exp ' + sdD(f.ct.expiry) + ' · rolls ' + sdD(f.rd) + ' ' + esc((f.s.params || {}).roll_time || '') : '') + (b.enabled ? '' : (f.rs.some(ScalpCalc.isOpen) ? ' · <span class="msc-amber">disabled — rungs not managed</span>' : ' · disabled')) + '</div>'
            + '<div class="msc-two"><div class="msc-card msc-tile"><small>LTP</small><b><span class="sd-ltp">' + sdPx(f.px.price, f.exch) + '</span></b>'
            + '<small>' + (f.px.live ? '' : 'last close · ') + 'next buy ' + sdPx(nb, f.exch) + (dist != null ? ' · ' + sdPct(dist, 1) : '') + '</small></div>'
            + '<div class="msc-card msc-tile"><small>Net P&amp;L</small><b>' + sdMoney(f.real.net + f.g.unrealised) + '</b><small>realised ' + plain(sdAmt(f.real.net)) + ' + live ' + plain(sdAmt(f.g.unrealised)) + '</small></div></div>'
            + '<div class="msc-card"><div class="msc-ctop"><span class="msc-name">Grid now</span><span class="msc-flex"></span><span class="msc-mut">' + f.g.lotsUsed + ' of ' + f.g.lotCap + ' lots · ' + f.g.rungsLeft + ' left</span></div>'
            + (wide() ? snap(f) + '</div>'   // Duo upright: the same card as the Dashboard — grid picture beside its details (owner 18-Dec)
              : sdGridSvg(f.s, f.g, f.px.price, f.exch)
                + '<div class="msc-mut msc-small">' + (f.g.capPrice != null ? 'cap reached at ' + sdPx(f.g.capPrice, f.exch) : (f.g.rungsLeft ? 'buys blocked' : 'cap reached'))
                + ' · exposure @ cap ' + plain(sdAmt(f.g.exposureCap)) + ' · margin ' + plain(sdAmt(f.g.marginCap)) + '</div></div>');
        // Open rungs
        var open = f.rs.filter(ScalpCalc.isOpen).sort(function (a, c) { return (c.rung_no || 0) - (a.rung_no || 0); });
        var co = chev('o:' + bid);
        h += '<div class="msc-card msc-tblcard"><div class="msc-ctop"><span class="msc-tog" data-msc-fold="o:' + bid + '">' + co.ch + '</span><span class="msc-name">Open rungs · ' + open.length + '</span>'
            + '<span class="msc-flex"></span><span class="msc-legend">' + dot('green') + 'resting ' + dot('amber') + 'parked ' + dot('red') + 'none</span>'
            + (open.length ? '<span class="msc-x" data-msc-close="' + bid + '" title="Close all">✕</span>' : '') + '</div>';
        if (!co.shut) {
            h += open.length ? '<table class="msc-tbl"><thead><tr><th>#</th><th class="r">Entry<br><small>entered</small></th><th class="r">Target</th><th class="r">MTM</th><th></th><th></th></tr></thead><tbody>'
                + open.map(function (r) {
                    var rp = ScalpCalc.priceOf(r.symbol, ltp, d.lastClose).price;
                    var old = r.symbol !== f.ct.symbol ? '<small class="msc-amber"> old contract</small>' : '';
                    return '<tr><td>' + (r.rung_no || '?') + '</td><td class="r">' + sdPx(r.entry_price, f.exch) + '<br><small>' + day(r.entry_at) + ' · ' + sdAge(r.entry_at, now) + '</small>' + old + '</td>'
                        + '<td class="r">' + sdPx(r.target, f.exch) + '</td><td class="r">' + sdMoney(ScalpCalc.rungUnrealised(r, rp)) + '</td>'
                        + '<td class="c">' + dot(ScalpCalc.tpState(r)) + '</td>'
                        + '<td class="c">' + (r.status !== 'pending' ? '<span class="msc-x" data-msc-close="' + bid + '" data-msc-rung="' + r.id + '" title="Close this rung">✕</span>' : '') + '</td></tr>';
                }).join('') + '</tbody></table>' : '<div class="msc-mut msc-small">Flat — no open rungs.</div>';
        }
        h += '</div>';
        // Closed rungs (the view's time range)
        var rg = sdRange();
        var closed = f.rs.filter(function (r) { return ScalpCalc.isClosed(r) && ScalpCalc.inRange(r.exit_at ? new Date(r.exit_at).getTime() : null, rg); })
            .sort(function (a, c) { return String(c.exit_at).localeCompare(String(a.exit_at)); });
        var tot = ScalpCalc.realised(closed, { from: null, to: Infinity }, d.booksById);
        var cc = chev('c:' + bid);
        h += '<div class="msc-card msc-tblcard"><div class="msc-ctop"><span class="msc-tog" data-msc-fold="c:' + bid + '">' + cc.ch + '</span><span class="msc-name">Closed rungs · ' + closed.length + '</span>'
            + '<span class="msc-flex"></span><span class="msc-mut">' + esc(sdRangeLabel()) + ' · net ' + plain(sdAmt(tot.net)) + '</span></div>';
        if (!cc.shut) {
            h += closed.length ? '<table class="msc-tbl"><thead><tr><th>#</th><th class="r">Entry<br><small>entered</small></th><th class="r">Exit<br><small>exited</small></th><th class="r">Net</th></tr></thead><tbody>'
                + closed.map(function (r) {
                    return '<tr><td>' + (r.rung_no || '?') + '</td><td class="r">' + sdPx(r.entry_price, f.exch) + '<br><small>' + day(r.entry_at) + '</small></td>'
                        + '<td class="r">' + sdPx(r.exit_price, f.exch) + '<br><small>' + day(r.exit_at) + '</small></td>'
                        + '<td class="r">' + sdMoney(ScalpCalc.rungNet(r, b)) + '</td></tr>';
                }).join('') + '</tbody></table>' : '<div class="msc-mut msc-small">None in ' + esc(sdRangeLabel()) + '.</div>';
        }
        return h + '</div>';
    }

    // ── Controls ──────────────────────────────────────────────────────────────
    function controls() {
        var d = _sd.data;
        var strats = (d.strategies || []).filter(function (s) { return !s.hidden || sdStratOpen(s.id).length; });
        var h = strats.map(function (s) {
            var sp = s.params || {}; var ex = sp.tick_size < 1 ? 'NSE' : 'MCX';
            var books = (d.books || []).filter(function (b) { return b.strategy_id === s.id && (!b.hidden || sdOpenRungs(b.id).length); });
            var allPaused = books.length && books.every(function (b) { return b.params && b.params.scalp && b.params.scalp.paused; });
            return '<div class="msc-scard"><div class="msc-shead"><div class="msc-hrow"><i class="msc-dot ' + (s.enabled ? 'g' : 'o') + '"></i><b>' + esc(s.display_name || s.code) + '</b>'
                + '<span class="msc-side">' + String(sp.direction || 'long').toUpperCase() + '</span><span class="msc-flex"></span>'
                + '<button type="button" class="msc-ib" data-msc-act="run" data-id="' + s.id + '" aria-label="Run now">⚡</button>'
                + '<button type="button" class="msc-ib" data-msc-act="spause" data-id="' + s.id + '" aria-label="Pause or resume all books">' + (allPaused ? '▶' : '⏸') + '</button>'
                + '<button type="button" class="msc-ib" data-msc-act="sset" data-id="' + s.id + '" aria-label="Settings">⚙</button></div>'
                + '<div class="msc-skv">Entry <b>' + sdPx(sp.entry_interval, ex) + '</b> · target <b>' + sdPx(sp.target_interval, ex) + '</b> · band <b>' + sdPx(sp.band_lower, 'MCX') + '–' + sdPx(sp.band_upper, 'MCX')
                + '</b> · roll <b>' + (sp.roll_days_before || '-') + ' days · ' + esc(sp.roll_time || '-') + '</b> · tick <b>' + (sp.tick_size || '-') + '</b></div></div>'
                + (books.length ? books.map(function (b) {
                    var st = (b.params && b.params.scalp) || {}; var ct = b.contract || {};
                    var used = sdOpenRungs(b.id).reduce(function (n, r) { return n + Number(r.qty_lots); }, 0);
                    return '<div class="msc-brow"><i class="msc-dot ' + (!b.enabled ? 'o' : st.paused ? 'r' : 'g') + '"></i><span class="msc-bname"><b>' + esc(b.display_name) + '</b>'
                        + '<small>' + esc(String(ct.symbol || '-').replace(/^[A-Z]+:/, '')) + ' · next buy ' + sdPx(b.next_entry_level, ct.exchange || sdExch(ct.symbol))
                        + (st.paused ? ' · paused' : '') + (b.enabled ? '' : ' · disabled') + '</small></span>'
                        + '<span class="msc-mut">' + used + ' of ' + (b.lot_cap || '-') + '</span>'
                        + '<button type="button" class="msc-ib l" data-msc-act="bpause" data-id="' + b.id + '" aria-label="Pause or resume">' + (st.paused ? '▶' : '⏸') + '</button>'
                        + '<button type="button" class="msc-ib l" data-msc-act="bset" data-id="' + b.id + '" aria-label="Settings">⚙</button></div>';
                }).join('') : '<div class="msc-brow msc-mut">No ' + _sdUi.mode + ' books.</div>') + '</div>';
        }).join('');
        return h + '<div class="msc-mut msc-small msc-pad">New strategy, New book, Roll now, Disable / Enable, Retire: on the desktop (Q9).</div>';
    }

    // ── render ────────────────────────────────────────────────────────────────
    function render() {
        var root = byId('msc-root');
        if (!root || !document.body.classList.contains('msc-scalp')) return;
        if (!ready()) { root.innerHTML = header0() + '<div class="msc-body"><div class="msc-card msc-empty">' + (_sd && _sd.err ? '⛔ ' + esc(_sd.err) : 'Loading…') + '</div></div>'; return; }
        var scroll = root.querySelector('.msc-pane') ? [].map.call(root.querySelectorAll('.msc-pane'), function (p) { return p.scrollTop; }) : [];
        var mainTab = MSC.tab;
        var titles = { dash: 'Scalp', books: 'Books', controls: 'Controls' };
        var left;
        if (mainTab === 'book') {
            var b = _sd.data.booksById[MSC.bookId];
            left = header(esc(b ? b.display_name : 'Book'), 'tab:' + MSC.prev) + '<div class="msc-body">' + book(MSC.bookId) + '</div>';
        } else {
            left = header(titles[mainTab] || 'Scalp', 'leave') + '<div class="msc-body">' + (mainTab === 'books' ? booksList() : mainTab === 'controls' ? controls() : dash()) + '</div>';
        }
        root.innerHTML = '<div class="msc-pane">' + left + '</div>' + bnav();
        [].forEach.call(root.querySelectorAll('.msc-pane'), function (p, i) { if (scroll[i]) p.scrollTop = scroll[i]; });
        MSC.last = Date.now();
    }
    function header0() { return '<div class="msc-head"><div class="msc-hrow"><button type="button" class="msc-back" data-msc="leave">‹</button><span class="msc-title">Scalp</span></div></div>'; }
    function schedule(soon) {
        if (MSC.timer) return;
        var wait = soon ? 30 : Math.max(30, 800 - (Date.now() - MSC.last));   // price ticks: at most ~1 redraw a second
        MSC.timer = setTimeout(function () { MSC.timer = null; render(); }, wait);
    }

    function onClick(e) {
        var t = e.target.closest('[data-msc],[data-msc-tab],[data-msc-fold],[data-msc-book],[data-msc-close],[data-msc-act]');
        if (!t) return;
        if (t.hasAttribute('data-msc-close')) {
            e.stopPropagation(); sdCloseModal(t.getAttribute('data-msc-close'), t.getAttribute('data-msc-rung') || null); return;
        }
        if (t.hasAttribute('data-msc-fold')) {
            var k = t.getAttribute('data-msc-fold'); var cur = MSC.fold[k] == null ? false : MSC.fold[k];
            MSC.fold[k] = !cur; save(); render(); return;
        }
        if (t.hasAttribute('data-msc-act')) {
            var a = t.getAttribute('data-msc-act'), id = t.getAttribute('data-id');
            if (a === 'run') sdRunNow(id); else if (a === 'spause') sdPauseStrategy(id); else if (a === 'sset') sdStrategySettings(id);
            else if (a === 'bpause') sdPauseBook(id); else if (a === 'bset') sdBookSettings(id);
            return;
        }
        if (t.hasAttribute('data-msc-book')) {
            MSC.bookId = t.getAttribute('data-msc-book');
            if (MSC.tab !== 'book') MSC.prev = MSC.tab; MSC.tab = 'book';
            save(); render(); var bp = q('#msc-root .msc-pane'); if (bp) bp.scrollTop = 0; return;
        }
        if (t.hasAttribute('data-msc-tab')) { MSC.tab = t.getAttribute('data-msc-tab'); MSC.prev = MSC.tab; save(); render(); var p = q('#msc-root .msc-pane'); if (p) p.scrollTop = 0; return; }
        var v = t.getAttribute('data-msc');
        if (v === 'leave') { document.body.classList.remove('msc-scalp'); return; }
        if (v && v.indexOf('tab:') === 0) { MSC.tab = v.slice(4); save(); render(); }
    }
    function onChange(e) {
        if (!e.target.matches('[data-msc-view]')) return;
        MSC.viewId = e.target.value; save();
        if (_sd.vm) _sd.vm.applyView(MSC.viewId);   // the desktop's own view switch; its refresh re-draws us
        schedule(true);
    }

    // Open on the phone's own last view, else the view called "All" (plan §10: opens on the All view).
    function pickView() {
        var vm = _sd.vm; if (!vm || !vm.views || !vm.views.length) return false;
        var want = MSC.viewId && vm.views.some(function (v) { return v.id === MSC.viewId; }) ? MSC.viewId
            : (vm.views.filter(function (v) { return String(v.name).toLowerCase() === 'all'; })[0] || {}).id;
        if (want && vm.activeViewId !== want) { vm.applyView(want); MSC.viewId = want; save(); }
        return true;
    }

    // Wrap the desktop's draw calls once, so a data refresh or a price tick also re-draws the phone.
    function hook() {
        if (typeof sdRenderAll === 'function' && !sdRenderAll._msc) {
            var ra = sdRenderAll; window.sdRenderAll = function () { var r = ra.apply(this, arguments); schedule(true); return r; }; window.sdRenderAll._msc = true;
        }
        if (typeof scalpDashOnPrices === 'function' && !scalpDashOnPrices._msc) {
            var op = scalpDashOnPrices; window.scalpDashOnPrices = function () { var r = op.apply(this, arguments); if (document.body.classList.contains('msc-scalp')) schedule(false); return r; }; window.scalpDashOnPrices._msc = true;
        }
        // The desktop pop-ups (settings, close, run now) open in the desktop page, which is hidden on the phone:
        // give them a host on the page body so they show full screen.
        var host = byId('sd-modal-host');
        if (host && host.parentNode !== document.body) document.body.appendChild(host);
        if (host) host.classList.add('msc-modalhost');
    }

    function open() {
        document.body.classList.add('msc-scalp');
        if (typeof autoSwitchFamily === 'function') autoSwitchFamily('scalpdash');
        hook();
        var tries = 0;
        (function wait() {   // the desktop dashboard builds its views a moment after it opens
            hook();
            if (pickView() || tries++ > 40) { schedule(true); return; }
            schedule(true); setTimeout(wait, 250);
        })();
    }

    // Auto Trading landing (m-auto.js) — add the Scalp block beside MS007.
    function tile() {
        var grid = q('.automation-container > .mau-landing .mh-grid');
        if (!grid || q('[data-msc-open]', grid)) return;
        var b = document.createElement('button'); b.type = 'button'; b.className = 'mh-tile'; b.setAttribute('data-msc-open', '1');
        b.innerHTML = '<span class="mh-ico">🪜</span><span class="mh-name">Scalp</span><span class="mh-desc">Grid books · live and paper</span>';
        b.addEventListener('click', open);
        grid.appendChild(b);
    }
    function attach() {
        tile();
        var panel = byId('au-fam-scalpdash');
        if (!panel) return;
        if (!byId('msc-root')) {
            var root = document.createElement('div'); root.id = 'msc-root'; root.className = 'msc-root';
            panel.appendChild(root);
            root.addEventListener('click', onClick);
            root.addEventListener('change', onChange);
        }
        hook();
        if (document.body.classList.contains('msc-scalp')) schedule(true);
    }

    window.addEventListener('resize', function () { if (document.body.classList.contains('msc-scalp')) schedule(true); });
    var _orig = window.loadModule;
    if (typeof _orig === 'function') {
        window.loadModule = async function (moduleName) {
            if (moduleName === 'automation') document.body.classList.remove('msc-scalp');   // always open on the landing
            var r = await _orig.apply(this, arguments);
            attach(); setTimeout(attach, 300);   // m-auto.js draws the landing in its own wrapper
            return r;
        };
    }
    attach();
})();
