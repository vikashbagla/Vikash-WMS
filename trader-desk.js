// ============================================================================
// trader-desk.js — the Trader Desk's screens (Trader Desk Plan v1, phase 5; 31-Dec-2026)
// ----------------------------------------------------------------------------
// One file for every place the desk shows: the owner's desktop (Auto Trading › Trader Desk), the owner's phone (Dashboard,
// Orders, Controls), and a trader's own "My desk" (the same three pages, to view), with his order sheet.
// • It talks to ONE server function, wms-trader-desk. What a trader's login may see, and every check on an order, is
//   decided there; nothing about another book is ever sent to him, so there is nothing here to hide.
// • An order: the reference is saved on the device BEFORE it is sent. No clear answer → the order list is searched for
//   it; a re-send carries the same reference, which the server refuses to place twice.
// • Prices: the app's own live prices (wmsLivePrices). MTM = units × (last − entry price). Today's P&L is the same sum
//   the server's day's-loss limit uses.
// • Does not touch the owner's Broker order window (broker-order-modal.js, m-order.js).
// ============================================================================
(function () {
    'use strict';
    var D = { desk: null, desks: null, orders: null, page: 'dash', err: '', id: null, from: null, to: null, df: null, root: null, timer: null, last: 0, busy: false, readAt: 0 };
    var LIM = [['order_value', 'One order, at most', 1], ['exposure', 'Open exposure, at most', 1], ['contracts', 'Different contracts open, at most', 0], ['orders_day', 'Orders a day, at most', 0],
        ['price_pct', 'Limit price, within a % of the last', 2], ['day_loss', "Day's loss that stops new orders", 1]];
    var ALLOW = [['nfo', 'NSE F&O'], ['write_options', 'Writing options'], ['mcx', 'MCX'], ['equity', 'Shares']];
    var SENT = 'wms_desk_sent_v1';

    function el(t, c, h) { var e = document.createElement(t); if (c) e.className = c; if (h != null) e.innerHTML = h; return e; }
    function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function q(s, r) { return (r || document).querySelector(s); }
    function qa(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
    function n(v) { return Number(v) || 0; }
    function phone() { return !!window.WMS_PHONE && (typeof wmsPhoneMode !== 'function' || wmsPhoneMode()); }
    function trader() { return typeof wmsIsTrader === 'function' && wmsIsTrader(); }
    function owner() { return !!(window.wmsAccess && wmsAccess.isOwner); }
    var UP = window.matchMedia('screen and (min-width: 601px)');            // tables, as on the desktop (the Duo opened upright too)
    function wide() { return UP.matches; }
    function bare(s) { return String(s || '').replace(/^[A-Z]+:/, ''); }
    function amt(v) { return !n(v) ? '0' : typeof formatAmount === 'function' ? String(formatAmount(v)).replace(/<[^>]*>/g, '') : String(Math.round(v)); }     // the app's own format, as plain text
    function px(v) { return typeof formatPrice === 'function' ? formatPrice(v) : String(v); }
    function unit() { return typeof getUnitDescription === 'function' ? getUnitDescription() : '₹'; }
    function money(v) { if (v == null) return '<span class="tdk-mut">-</span>'; return '<b class="' + (v < 0 ? 'tdk-r' : v > 0 ? 'tdk-g' : '') + '">' + (v < 0 ? '-' : v > 0 ? '+' : '') + amt(Math.abs(v)) + '</b>'; }
    function lots(k) { return k + (Math.abs(k) === 1 ? ' lot' : ' lots'); }
    function day(iso) { return new Date(new Date(iso).getTime() + 330 * 60000).toISOString().slice(0, 10); }
    function today() { return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); }
    var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    function dm(iso) { var d = day(iso), t = new Date(new Date(iso).getTime() + 330 * 60000).toISOString().slice(11, 16); return d.slice(8) + '-' + MON[+d.slice(5, 7) - 1] + ' ' + t; }
    function dd(d) { return d ? d.slice(8, 10) + '-' + MON[+d.slice(5, 7) - 1] : ''; }
    function name(x) { return esc(x.name || bare(x.symbol)); }
    function say(t, k) { if (typeof showAlert === 'function') showAlert(t, k || 'info', k === 'error' ? 6000 : 3500); }

    // ---- the server ----
    async function api(action, body, ms) {
        if (typeof wmsEnsureFreshAuth === 'function') await wmsEnsureFreshAuth();
        var c = new AbortController(), t = setTimeout(function () { c.abort(); }, ms || 30000);
        try {
            var r = await fetch(window.SUPABASE_URL + '/functions/v1/wms-trader-desk', { method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }), signal: c.signal,
                body: JSON.stringify(Object.assign({ action: action, desk_id: D.id }, body || {})) });
            var j = await r.json(); j.http = r.status; return j;
        } finally { clearTimeout(t); }
    }
    async function load(soft) {
        if (D.busy) return; D.busy = true;
        try {
            if (!trader() && !D.desks) {
                var l = await api('desks'); if (!l.ok) throw new Error(l.http === 404 ? 'The Trader Desk is not switched on yet.' : l.error || 'not available');
                D.desks = l.desks; if (!D.id && l.desks[0]) D.id = l.desks[0].id;
            }
            if (trader() || D.id) { var j = await api('desk'); if (!j.ok) throw new Error(j.http === 404 ? 'The Trader Desk is not switched on yet.' : j.error || 'not available'); D.desk = j.desk; } else D.desk = null;
            D.err = ''; D.readAt = Date.now();
            if (D.page === 'orders' || (wide() && !phone())) await loadOrders();
        } catch (e) { if (!soft || !D.desk) D.err = /abort|fetch|JSON|token/i.test(e.message) ? 'No answer from the server. Try again.' : e.message; }
        finally { D.busy = false; draw(); plan(); }
    }
    async function loadOrders() { var j = await api('orders', { from: D.from, to: D.to }); if (j.ok) D.orders = j.orders; }
    // Read again every 5 s only while an order is waiting and the page is in use; otherwise every 2 minutes (plan 5.4).
    function plan() {
        clearTimeout(D.timer); if (!shown()) return;
        var w = D.desk && (D.desk.waiting || []).length;
        D.timer = setTimeout(function () { if (!document.hidden && shown()) load(true); else plan(); }, w ? 5000 : 120000);
    }
    function shown() { return !!(D.root && D.root.isConnected && D.root.offsetParent !== null) || !!q('.tdk-sheet.show'); }

    // ---- prices: the app's own ----
    function live(sym) { var v = typeof wmsLivePrices !== 'undefined' ? wmsLivePrices[bare(sym)] : null; return v && v.lp > 0 && (typeof wmsPxLive !== 'function' || wmsPxLive(v)) ? v : null; }
    function lp(sym) { var v = live(sym); return v ? v.lp : 0; }
    function prev(sym) { var v = live(sym); return v ? n(v.prev_close_price) || (v.ch != null ? v.lp - v.ch : 0) : 0; }
    function mtm(x, units) { var l = lp(x.symbol); return l ? units * (l - n(x.price)) : null; }
    function pnlToday() {                                              // the server's own sum (desk_core.ts dayPnl)
        var t = 0, rows = (D.desk && D.desk.day) || [];
        for (var i = 0; i < rows.length; i++) {
            var r = rows[i], s = r.units - r.units_today, l = lp(r.symbol), c = prev(r.symbol);
            if ((r.units && !l) || (s && !c)) return null;
            t += (r.units ? r.units * l : 0) - (s ? s * c : 0) - r.cost_today;
        }
        return t;
    }
    if (typeof wmsRegisterRefreshSymbolProvider === 'function') wmsRegisterRefreshSymbolProvider('trader_desk', function () {
        if (!shown() || !D.desk) return [];
        var s = {}; (D.desk.positions || []).concat(D.desk.day || []).forEach(function (p) { if (p.symbol) s[p.symbol] = 1; }); if (O.c) s[O.c.symbol] = 1;
        return Object.keys(s).map(function (x) { return { fyersKey: x, cacheKey: bare(x) }; });
    });
    (function hook() {
        if (typeof window.wmsRefreshRender !== 'function') { setTimeout(hook, 500); return; }
        var o = window.wmsRefreshRender; window.wmsRefreshRender = function () { var r = o.apply(this, arguments); try { if (shown()) { if (D.page === 'dash') draw(); paintOrderPrice(); } } catch (e) { console.warn('trader desk', e); } return r; };
    })();
    async function firstPrices() {                                     // on opening, before the app's next refresh
        if (!D.desk || !window.fyersCall) return;
        var s = {}; (D.desk.positions || []).concat(D.desk.day || []).forEach(function (p) { if (p.symbol && !live(p.symbol)) s[p.symbol] = 1; });
        s = Object.keys(s); if (!s.length) return;
        try { put(await window.fyersCall({ action: 'quotes', symbols: s })); draw(); } catch (e) { /* the next refresh fills them */ }
    }
    function put(d) { ((d && d.d) || []).forEach(function (it) { if (it && it.v && it.v.lp > 0 && typeof wmsLivePrices !== 'undefined') wmsLivePrices[bare(it.n || it.v.symbol)] = Object.assign({}, wmsLivePrices[bare(it.n || it.v.symbol)], it.v, { _saved: false }); }); }

    // =====================================================================
    // Pages
    // =====================================================================
    function books() { return D.desk.books || []; }
    function follow() { return books().filter(function (b) { return !b.trader; }); }
    function who() { return trader() ? 'My' : D.desk.trader || 'Trader'; }
    function pill() { var d = D.desk; if (!d) return ''; var p = trader() ? d.paused : d.params.paused; return '<span class="tdk-pill ' + (!d.enabled ? 'off' : p ? 'am' : '') + '">' + (!d.enabled ? 'Off' : p ? 'Paused' : 'On') + '</span>'; }
    function title() {
        var t = trader() ? 'My desk' : (phone() ? 'Trader Desk' : 'Auto Trading › Trader Desk') + (D.desk ? ' › ' + esc(D.desk.trader) : '');
        var pick = !trader() && D.desks && D.desks.length > 1 ? '<select data-t="pick">' + D.desks.map(function (x) { return '<option value="' + x.id + '"' + (x.id === D.id ? ' selected' : '') + '>' + esc(x.name) + '</option>'; }).join('') + '</select>' : '';
        var b = !D.desk ? '' : D.page === 'ctl' && !trader() ? '<button class="tdk-b" data-t="pause">' + (D.desk.params.paused ? 'Resume' : 'Pause') + (phone() ? '' : ' new orders') + '</button>'
            : D.page === 'ctl' ? '' : '<button class="tdk-b" data-t="new">' + (trader() ? '₹ Place order' : 'Place for ' + esc(D.desk.trader)) + '</button>';
        return '<div class="tdk-h">' + (phone() ? '<button class="tdk-back" data-t="leave" aria-label="Back">‹</button>' : '') + '<h2>' + t + '</h2>' + pill() + pick + '<i></i>' + b + '</div>' +
            (phone() ? '' : '<div class="tdk-tabs">' + [['dash', 'Dashboard'], ['ctl', 'Controls']].map(function (x) { return '<button data-p="' + x[0] + '" class="' + (D.page === x[0] ? 'on' : '') + '">' + x[1] + '</button>'; }).join('') + '</div>');
    }
    function nav() {
        if (!phone()) return '';
        return '<nav class="mau-bnav tdk-nav">' + [['dash', '📊', 'Dashboard'], ['orders', '📒', 'Orders'], ['ctl', '🎛️', 'Controls']].map(function (x) {
            return '<button type="button" class="mau-bitem' + (D.page === x[0] ? ' active' : '') + '" data-p="' + x[0] + '"><span class="mau-bico">' + x[1] + '</span>' + x[2] + '</button>'; }).join('') + '</nav>';
    }
    function meter(label, used, lim, isAmt, extra) {
        var f = isAmt ? amt : String, on = lim && lim.on, pc = on ? used / n(lim.value) * 100 : 0;
        return '<div class="tdk-m"><span>' + label + '</span><div><b>' + f(used) + '</b>' + (on ? ' of ' + f(n(lim.value)) : '') + '</div>' +
            (on ? '<u><s class="' + (pc >= 100 ? 'r' : pc >= 80 ? 'a' : '') + '" style="width:' + Math.min(100, pc).toFixed(1) + '%"></s></u>' : '<u class="no"></u>') +
            '<small>' + (on ? f(Math.max(0, n(lim.value) - used)) + ' left' : 'Limit not used') + (extra || '') + '</small></div>';
    }
    function meters() {
        var d = D.desk, L = trader() ? d.limits : d.params.limits, tb = trader() ? null : books().filter(function (b) { return b.trader; })[0], u = trader() ? d.used : d.used[tb.book_id], pre = trader() ? '' : esc(d.trader) + ' · ';
        var p = pnlToday(), low = p != null && p < 0 ? -p : 0, dl = L.day_loss;
        var h = meter(pre + (pre ? 'open exposure' : 'Open exposure'), u.exposure, L.exposure, true) + meter(pre + (pre ? 'contracts open' : 'Contracts'), u.contracts, L.contracts) +
            meter(pre + (pre ? 'orders today' : 'Orders today'), u.orders_day, L.orders_day) +
            '<div class="tdk-m"><span>' + pre + (pre ? "today's" : "Today's") + " P&amp;L</span><div>" + money(p) + '</div>' + (dl.on ? '<u><s class="' + (low >= n(dl.value) ? 'r' : low >= .8 * n(dl.value) ? 'a' : '') + '" style="width:' + Math.min(100, low / n(dl.value) * 100).toFixed(1) + '%"></s></u>' : '<u class="no"></u>') +
            '<small>' + (dl.on ? 'Stops at a loss of ' + amt(n(dl.value)) : 'Loss limit not used') + '</small></div>';
        if (!trader()) follow().forEach(function (b) { h += meter(esc(b.name) + ' · open exposure', d.used[b.book_id].exposure, (b.params.limits || {}).exposure, true); });
        return '<div class="tdk-card"><h3>' + (trader() ? 'My limits' : 'Positions and limits') + ' <small>· ' + unit() + ' · live</small></h3><div class="tdk-ms">' + h + '</div>' + (wide() ? table() : '') + '</div>';
    }
    /** One entry per contract: the trader's line and each following book's. */
    function contracts() {
        var m = {}, out = [];
        D.desk.positions.forEach(function (p) { if (!m[p.security_id]) { m[p.security_id] = { p: p, lines: [] }; out.push(m[p.security_id]); } m[p.security_id].lines.push(p); });
        return out;
    }
    function share(p) {
        var L = trader() || p.trader ? (trader() ? D.desk.limits : D.desk.params.limits).exposure : ((books().filter(function (b) { return b.book_id === p.book_id; })[0] || { params: {} }).params.limits || {}).exposure;
        return L && L.on ? ' <small>' + Math.round(n(p.exposure) / n(L.value) * 100) + '%</small>' : '';
    }
    function lotsOf(p) { return n(p.units) / (n(p.lot_size) || 1); }
    function factor(c) {
        var t = c.lines.filter(function (x) { return x.trader; })[0], f = c.lines.filter(function (x) { return !x.trader; })[0];
        return t && f && n(t.desk_lots) ? (Math.round(n(f.desk_lots) / n(t.desk_lots) * 100) / 100) + ' ×' : '';
    }
    function flag(c) {
        var bad = c.lines.filter(function (x) { return !x.match; });
        if (trader()) return bad.length ? '<span class="tdk-warn" title="Not all of it is on the desk">⚠</span>' : '';
        return bad.length ? '<button class="tdk-warn" data-t="count" data-s="' + c.p.security_id + '">⚠</button>' : '<span class="tdk-g">✓</span>';
    }
    function near(c) { var x = c.p.days_left; return x != null && x <= 4 ? '<div class="tdk-exp">' + (x === 0 ? 'Expires today' : 'Expires in ' + x + ' trading day' + (x === 1 ? '' : 's')) + ' (' + dd(c.p.expiry) + '). Close it or roll it.</div>' : ''; }
    function acts(c) {
        var fut = !c.p.option_type && c.p.expiry, t = trader() ? c.p : c.lines.filter(function (x) { return x.trader; })[0], h = '';
        if (t) h = '<button data-t="row" data-k="BUY" data-s="' + c.p.security_id + '" class="b">BUY</button><button data-t="row" data-k="SELL" data-s="' + c.p.security_id + '" class="s">SELL</button>' + (fut && n(t.desk_lots) ? '<button data-t="row" data-k="ROLL" data-s="' + c.p.security_id + '" class="r">ROLL</button>' : '');
        if (!trader()) c.lines.filter(function (x) { return !x.trader && n(x.desk_lots); }).forEach(function (x) { h += '<button data-t="row" data-k="FOLLOW" data-s="' + c.p.security_id + '" data-b="' + x.book_id + '">Close ' + esc(bookName(x.book_id)) + '</button>'; });
        return '<div class="tdk-acts">' + h + '</div>';
    }
    function bookName(id) { var b = books().filter(function (x) { return x.book_id === id; })[0]; return b ? b.name : ''; }
    function sums() {
        var o = {}; D.desk.positions.forEach(function (p) { var k = trader() || p.trader ? 't' : p.book_id, s = o[k] = o[k] || { e: 0, m: 0 }, m = mtm(p, n(p.units)); s.e += n(p.exposure); s.m = m == null || s.m == null ? null : s.m + m; });
        return o;
    }
    function table() {
        var C = contracts(), F = trader() ? [] : follow(), S = sums(), g = function (p) { return p ? '<td class="z">' + lotsOf(p) + '</td><td class="z">' + px(p.price) + '</td><td class="z">' + amt(n(p.exposure)) + share(p) + '</td><td class="z">' + money(mtm(p, n(p.units))) + '</td>' : '<td class="z"></td><td class="z"></td><td class="z"></td><td class="z"></td>'; };
        if (!C.length) return '<div class="tdk-none">No open positions.</div>';
        var hd = '<th>Lots</th><th>Entry</th><th>Exposure</th><th>MTM</th>';
        if (phone() && F.length) return '<div class="tdk-x"><table class="tdk-t"><thead><tr><th class="l">Contract</th><th>LTP</th><th class="l"></th>' + hd + '</tr></thead><tbody>' + C.map(function (c) {        // Duo opened upright: one line per book
            return c.lines.map(function (x, i) { return '<tr class="' + (i ? '' : 'top') + '" data-t="open" data-s="' + c.p.security_id + '">' + (i ? '' : '<td class="l" rowspan="' + c.lines.length + '"><b>' + name(c.p) + '</b><br><small>' + factor(c) + '</small> ' + flag(c) + near(c) + '</td><td rowspan="' + c.lines.length + '">' + (lp(c.p.symbol) ? px(lp(c.p.symbol)) : '-') + '</td>') + '<td class="l"><b>' + esc(x.trader ? D.desk.trader : bookName(x.book_id)) + '</b></td>' + g(x).replace(/ class="z"/g, '') + '</tr>'; }).join('') +
                (D.open === c.p.security_id ? '<tr><td colspan="7">' + acts(c) + '</td></tr>' : ''); }).join('') + [{ n: D.desk.trader, s: S.t }].concat(F.map(function (b) { return { n: b.name, s: S[b.book_id] }; })).map(function (y, i) { var v = y.s || { e: 0, m: 0 }; return '<tr class="tot"><td class="l">' + (i ? '' : 'Total') + '</td><td></td><td class="l">' + esc(y.n) + '</td><td></td><td></td><td>' + amt(v.e) + '</td><td>' + money(v.m) + '</td></tr>'; }).join('') + '</tbody></table></div>';
        return '<div class="tdk-x"><table class="tdk-t"><thead>' + (F.length ? '<tr><td colspan="2"></td><th colspan="4" class="c">' + esc(D.desk.trader) + '</th>' + F.map(function (b) { return '<td></td><th colspan="4" class="c">' + esc(b.name) + '</th>'; }).join('') + '<td></td></tr>' : '') +
            '<tr><th class="l">Contract</th><th>LTP</th>' + hd + F.map(function () { return '<th>Factor</th>' + hd; }).join('') + '<th>' + (trader() ? '' : 'WMS') + '</th></tr></thead><tbody>' +
            C.map(function (c) {
                var t = c.lines.filter(function (x) { return trader() || x.trader; })[0];
                return '<tr class="' + (D.open === c.p.security_id ? 'on' : '') + '" data-t="open" data-s="' + c.p.security_id + '"><td class="l"><b>' + name(c.p) + '</b>' + near(c) + '</td><td>' + (lp(c.p.symbol) ? px(lp(c.p.symbol)) : '-') + '</td>' + g(t) +
                    F.map(function (b) { return '<td>' + factor(c) + '</td>' + g(c.lines.filter(function (x) { return x.book_id === b.book_id && !x.trader; })[0]); }).join('') + '<td>' + flag(c) + '</td></tr>' +
                    (D.open === c.p.security_id ? '<tr class="act"><td colspan="' + (7 + F.length * 5) + '">' + acts(c) + '</td></tr>' : '');
            }).join('') + '<tr class="tot"><td class="l">Total</td><td></td><td></td><td></td><td>' + amt((S.t || { e: 0 }).e) + '</td><td>' + money((S.t || { m: 0 }).m) + '</td>' +
            F.map(function (b) { var s = S[b.book_id] || { e: 0, m: 0 }; return '<td></td><td></td><td></td><td>' + amt(s.e) + '</td><td>' + money(s.m) + '</td>'; }).join('') + '<td></td></tr></tbody></table></div>' +
            '<p class="tdk-n">Tap a line for BUY, SELL and ROLL.' + (trader() ? '' : ' ' + F.map(function (b) { return esc(b.name); }).join(', ') + ': only the lots from ' + esc(D.desk.trader) + "'s trades. % is the share of the limit. ✓ same as the trades in WMS · <span class='tdk-am'>⚠ differs, tap to see both counts</span>") + '</p>';
    }
    function cards() {
        var S = sums(), C = contracts();
        if (!C.length) return '<div class="tdk-card tdk-none">No open positions.</div>';
        return C.map(function (c) {
            var ln = c.lines.map(function (p) { return '<tr><td class="l">' + (trader() ? '' : '<b>' + esc(p.trader ? D.desk.trader : bookName(p.book_id)) + '</b> ') + lots(lotsOf(p)) + '</td><td>' + px(p.price) + '</td><td>' + amt(n(p.exposure)) + share(p) + '</td><td>' + money(mtm(p, n(p.units))) + '</td></tr>'; }).join('');
            return '<div class="tdk-card tdk-c" data-t="open" data-s="' + c.p.security_id + '"><div class="tdk-ct"><b>' + name(c.p) + '</b><span>' + (trader() ? '' : factor(c) ? factor(c) + ' · ' : '') + 'LTP ' + (lp(c.p.symbol) ? px(lp(c.p.symbol)) : '-') + ' ' + flag(c) + '</span></div>' + near(c) +
                '<table class="tdk-t s"><thead><tr><th class="l">Lots</th><th>Entry</th><th>Exposure</th><th>MTM</th></tr></thead><tbody>' + ln + '</tbody></table>' + (D.open === c.p.security_id ? acts(c) : '') + '</div>';
        }).join('') + '<div class="tdk-card tdk-sum"><b>Total MTM</b><span>' + (trader() ? money((S.t || {}).m) : esc(D.desk.trader) + ' ' + money((S.t || { m: 0 }).m) + follow().map(function (b) { return ' · ' + esc(b.name) + ' ' + money((S[b.book_id] || { m: 0 }).m); }).join('')) + '</span></div>';
    }
    function dash() {
        var u = trader() ? 1 : 0, warn = !D.desk.enabled ? '<div class="tdk-box am">Orders are switched off for this desk.</div>' : !D.desk.pin.set ? '<div class="tdk-box am">' + (u ? 'You have no order PIN yet. Ask the owner.' : 'There is no order PIN yet. Create it on Controls.') + '</div>' : D.desk.pin.blocked ? '<div class="tdk-box r">' + (u ? 'Your PIN is blocked. Ask the owner to reset it.' : 'His PIN is blocked after 5 wrong tries. Reset it on Controls.') + '</div>' : '';
        return warn + meters() + (wide() ? '' : cards()) + (phone() ? '' : orders());
    }

    // ---- orders ----
    var ST = { waiting: ['Waiting', 'am'], part_filled: ['Part filled', 'am'], filled: ['Filled', 'tdk-g'], part_cancelled: ['Part filled, rest cancelled', ''], cancelled: ['Cancelled', 'tdk-mut'], rejected: ['Rejected', 'tdk-r'], stopped: ['Stopped', 'am'] };
    var WHY = { order_value: 'one-order limit', exposure: 'open exposure limit', contracts: 'contracts limit', orders_day: 'orders-a-day limit', price_pct: 'price limit', day_loss: "day's loss limit", paused: 'paused', not_allowed: 'not allowed', mismatch: 'count differs', elsewhere: 'not on the desk', waiting_exit: 'an exit is waiting', no_price: 'no live price', not_held: 'not held', roll: 'cannot roll', contract: 'contract' };
    function result(o) {
        var s = ST[o.state] || [o.state, ''], t = s[0];
        if (o.state === 'part_filled' || o.state === 'part_cancelled') t = 'Filled ' + o.filled + ' of ' + o.lots + (o.state === 'part_cancelled' ? ', rest cancelled' : '');
        if (o.state === 'stopped') t = 'Stopped: ' + (WHY[o.code] || 'not allowed');
        return '<span class="' + (s[1] === 'am' ? 'tdk-am' : s[1]) + '">' + esc(t) + '</span>' + (o.waiting ? ' <button class="tdk-b x" data-t="cancel" data-c="' + o.command_id + '">Cancel</button>' : '');
    }
    function lotOf(o, id) { var l = (o.lines || []).filter(function (x) { return id ? x.book_id === id && !x.trader : x.trader; })[0]; return l ? l.ordered : ''; }
    function side(o) { return '<b class="' + (o.side === 'SELL' ? 'tdk-r' : 'tdk-g') + '">' + esc(o.side || '') + '</b>'; }
    function tag(o) { return (o.roll_role ? ' <em>roll</em>' : '') + (o.by === 'owner' && o.type !== 'stopped' ? ' <em>' + (trader() ? 'placed for you' : 'by you') + '</em>' : ''); }
    function orders() {
        var L = D.orders, F = trader() ? [] : follow(), body;
        if (!L) body = '<div class="tdk-none">Loading…</div>';
        else if (!L.length) body = '<div class="tdk-none">No orders in this period.</div>';
        else if (wide()) body = '<div class="tdk-x"><table class="tdk-t o"><thead><tr><th class="l">Date</th><th class="l">Order</th><th>' + (trader() ? 'Lots' : esc(D.desk.trader)) + '</th>' + F.map(function (b) { return '<th>' + esc(b.name) + '</th>'; }).join('') + '<th>Price</th><th>Result</th></tr></thead><tbody>' + L.map(function (o) {
            return '<tr><td class="l">' + dm(o.at) + '</td><td class="l">' + side(o) + ' ' + name(o) + tag(o) + '</td><td>' + (o.type === 'stopped' || trader() ? o.lots || '' : lotOf(o)) + '</td>' + F.map(function (b) { return '<td>' + (o.type === 'stopped' ? '' : lotOf(o, b.book_id)) + '</td>'; }).join('') +
                '<td>' + priceOf(o) + '</td><td>' + result(o) + (o.reason ? '<small>' + esc(o.reason) + '</small>' : '') + '</td></tr>'; }).join('') + '</tbody></table></div>';
        else body = L.map(function (o) {
            return '<div class="tdk-o"><div><span>' + side(o) + ' <b>' + (o.type === 'stopped' || trader() ? o.lots || '' : lotOf(o) || o.lots) + '</b> &nbsp;<b>' + name(o) + '</b>' + tag(o) + '</span><span>' + priceOf(o) + '</span></div><div><small>' + dm(o.at) + (o.type === 'stopped' ? '' : F.map(function (b) { var v = lotOf(o, b.book_id); return v ? ' · ' + esc(b.name) + ' ' + v : ''; }).join('')) + '</small><span>' + result(o) + '</span></div>' + (o.reason ? '<small>' + esc(o.reason) + '</small>' : '') + '</div>'; }).join('');
        return '<div class="tdk-card tdk-ords"><div class="tdk-oh"><h3>Orders <small>· ' + (L ? L.length : '…') + ' in this period</small></h3><div id="tdkDf"></div></div>' + body + '</div>';
    }
    function priceOf(o) { return o.fill_price ? px(o.fill_price) : o.price ? 'limit ' + px(o.price) : o.type === 'order' ? 'market' : ''; }
    function filter() {                                                 // the date filter of the Transactions page, kept across redraws
        var h = q('#tdkDf'); if (!h || typeof wmsDateFilter !== 'function') return;
        if (D.dfEl) { h.replaceWith(D.dfEl); return; }
        D.dfEl = h; D.starting = true;
        D.df = wmsDateFilter(h, { default: 'today', persistKey: 'wms_tdk_orders_v1', transactions: (typeof trTransactions !== 'undefined' && trTransactions) || [], onChange: function (a, b) { D.from = a || null; D.to = b || null; if (!D.starting) refreshOrders(); } });
        D.starting = false; var r = D.df.getRange(); if (r) { D.from = r.from || null; D.to = r.to || null; }
        refreshOrders();
    }
    async function refreshOrders() { D.orders = null; try { await loadOrders(); } catch (e) { D.orders = D.orders || []; say('The orders could not be read. Try again.', 'error'); } draw(); }

    // ---- controls ----
    function sw(on) { return '<span class="tdk-sw ' + (on ? 'on' : '') + '">' + (on ? '● On' : '○ Off') + '</span>'; }
    function lv(k, v) { var t = LIM.filter(function (x) { return x[0] === k; })[0][2]; return t === 1 ? amt(n(v)) : t === 2 ? n(v) + '%' : String(n(v)); }
    function ctl() {
        var d = D.desk, P = trader() ? d : d.params, ed = function (k) { return trader() ? '' : '<button class="tdk-b s" data-t="edit" data-k="' + k + '">Edit</button>'; }, T = trader() ? 'I' : esc(d.trader);
        var may = ALLOW.map(function (a) { var on = !!P.allow[a[0]]; return '<div class="tdk-kv"><span>' + a[1] + '</span><b class="' + (on ? '' : 'tdk-mut') + '">' + (on ? 'allowed' : 'not allowed') + '</b>' + sw(on) + '</div>'; }).join('');
        var lim = LIM.map(function (a) { var l = P.limits[a[0]] || {}; return '<div class="tdk-kv"><span>' + a[1] + '</span><b class="' + (l.on ? '' : 'tdk-mut') + '">' + (l.on ? lv(a[0], l.value) : 'not used') + '</b>' + sw(l.on) + '</div>'; }).join('');
        var h = '<div class="tdk-card"><div class="tdk-ch"><h3>What ' + T + ' may trade</h3>' + ed('may') + '</div>' + (trader() ? '' : '<div class="tdk-kv"><span>Account</span><b>' + esc(d.account_name) + '</b></div><div class="tdk-kv"><span>His login</span><b>' + esc(d.params.login_email || 'not set') + '</b></div><div class="tdk-kv"><span>Orders for this desk</span><b></b>' + sw(d.enabled) + '</div>') + may + '</div>' +
            '<div class="tdk-card"><div class="tdk-ch"><h3>' + (trader() ? 'My limits' : 'Limits') + ' <small>· ' + unit() + '</small></h3>' + ed('lim') + '</div>' + lim + '</div>';
        if (trader()) return h + '<div class="tdk-card tdk-kv"><span>Order PIN <small>' + (d.pin.set ? 'set ' + dd(day(d.pin.set_at)) : 'not set yet') + '</small></span>' + (d.pin.set ? '<button class="tdk-b s" data-t="chpin">Change PIN</button>' : '') + '</div><p class="tdk-n c">These are set for you. To change one, ask the owner.</p>';
        h += '<div class="tdk-card"><div class="tdk-ch"><h3>Books: who gets what from each order</h3>' + ed('books') + '</div>' + books().map(function (b) { var L = b.params.limits || {}; return '<div class="tdk-kv"><span><b>' + esc(b.name) + '</b> &nbsp;' + n(b.factor) + ' × · ' + (b.trader ? 'limits as above' : (L.order_value && L.order_value.on ? amt(n(L.order_value.value)) + ' an order' : 'no limit for one order') + ' · ' + (L.exposure && L.exposure.on ? amt(n(L.exposure.value)) + ' open' : 'no open limit')) + ' · ' + esc((b.tags || []).join(', ')) + '</span>' + sw(b.enabled && !b.params.paused) + '</div>'; }).join('') + '<p class="tdk-n">' + example() + '</p></div>' +
            '<div class="tdk-card"><div class="tdk-kv"><span>Order PIN <small>' + (!d.pin.ready ? 'the PIN key is not in Supabase yet' : d.pin.set ? 'set ' + dd(day(d.pin.set_at)) + ' · ' + d.pin.tries + ' wrong tries' + (d.pin.blocked ? ' · blocked' : '') : 'not set yet') + '</small></span><button class="tdk-b s" data-t="pin"' + (d.pin.ready ? '' : ' disabled') + '>' + (d.pin.set ? 'Reset PIN' : 'Create PIN') + '</button></div>' +
            (d.positions.some(function (p) { return n(p.desk_lots); }) ? '' : '<div class="tdk-kv"><span>Open positions <small>his first day: count what he already holds</small></span><button class="tdk-b s" data-t="opening">Show the list</button></div>') + '</div>';
        return '<div class="tdk-two">' + h + '</div>';
    }
    function example() { var f = follow()[0]; if (!f) return ''; var v = Math.floor(4 * n(f.factor) + .5); return esc(D.desk.trader) + ' buys 4 → ' + esc(f.name) + ' buys ' + v + '. One order of ' + (4 + v) + ' goes to the broker; both get the same price.'; }

    function draw() {
        var r = D.root; if (!r) return;
        var y = r.scrollTop, b = D.err ? '<div class="tdk-card tdk-none">' + esc(D.err) + '<br><button class="tdk-b" data-t="again">Try again</button></div>'
            : !D.desk ? (D.desks && !D.desks.length ? '<div class="tdk-card tdk-none">No trader has a desk yet.<br><button class="tdk-b" data-t="edit" data-k="new">Set up a desk</button></div>' : '<div class="tdk-card tdk-none">Loading…</div>')
            : D.page === 'dash' ? dash() : D.page === 'orders' ? orders() : ctl();
        if (D.dfEl && D.dfEl.parentNode) D.dfEl.remove();
        r.innerHTML = title() + '<div class="tdk-body">' + b + '</div>' + nav();
        r.className = 'tdk' + (phone() ? ' ph' : '') + (wide() ? ' w' : '');
        r.scrollTop = y; filter();
    }

    // =====================================================================
    // Sheets
    // =====================================================================
    function sheet(html, cls) {
        var s = el('div', 'tdk tdk-sheet show ' + (cls || '') + (phone() ? ' ph' : ''), '<div class="tdk-s">' + html + '</div>');
        s.addEventListener('click', function (e) { if (e.target === s && !s.classList.contains('full') && !O.busy) s.remove(); });
        document.body.appendChild(s); return s;
    }
    function top() { var a = qa('.tdk-sheet.show'); return a[a.length - 1]; }
    window.wmsTdkOpen = function () { return !!top() || !!(phone() && D.root && D.root.offsetParent !== null); };
    window.wmsTdkBack = function () { if (O.busy) return true; var t = top(); if (t) { if (O.pad && O.pad.isOpen()) O.pad.close(); else t.remove(); return true; } if (window.wmsTdkOpen()) { leave(); return true; } return false; };
    function ask(title, text, ok, run, danger) {
        var s = sheet('<h2>' + title + '</h2><div class="tdk-p">' + text + '</div><div class="tdk-msg"></div><div class="tdk-f"><button class="tdk-b" data-x>Back</button><button class="tdk-b p' + (danger ? ' d' : '') + '" data-ok>' + ok + '</button></div>');
        q('[data-x]', s).onclick = function () { s.remove(); };
        q('[data-ok]', s).onclick = async function () {
            var b = this; b.disabled = true;
            try { var j = await run(s); if (j && j.ok === false) throw new Error(j.error || 'not saved'); if (j !== 'stay') { s.remove(); load(); } } catch (e) { q('.tdk-msg', s).textContent = e.message; b.disabled = false; }
        };
        return s;
    }

    // ---- edit: old and new values are listed before anything is saved ----
    function blank() { return { code: '', name: '', enabled: false, params: { account: null, trader_id: '', login_email: '', paused: false, allow: { nfo: true, write_options: true, mcx: false, equity: false },
        limits: { order_value: { on: true, value: 7500000 }, exposure: { on: true, value: 20000000 }, contracts: { on: true, value: 6 }, orders_day: { on: true, value: 15 }, price_pct: { on: false, value: 3 }, day_loss: { on: false, value: null } } },
        books: [] }; }
    function current() { var d = D.desk; return { code: d.code, name: d.name, enabled: d.enabled, params: JSON.parse(JSON.stringify(d.params)), books: books().map(function (b) { return { trader_id: b.trader_id, name: b.name, factor: n(b.factor), tags: b.tags || [], enabled: b.enabled, params: JSON.parse(JSON.stringify(b.params || {})) }; }) }; }
    function unitDiv() { return 1000; }                                    // amounts are typed in ₹ '000, whatever the page shows
    function inv() { return Object.values((window.wmsRefData && wmsRefData.investorObjMap) || {}); }
    function edit(kind) {
        var S = kind === 'new' ? blank() : current(), old = kind === 'new' ? null : current(), rows = [], h = '';
        var chk = function (id, label, on) { return '<label class="tdk-kv"><span>' + label + '</span><input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + '></label>'; };
        var lim = function (id, a, l) { return '<div class="tdk-kv"><span>' + a[1] + (a[2] === 1 ? " (₹ '000)" : a[2] === 2 ? ' (%)' : '') + '</span><input inputmode="decimal" id="' + id + '" value="' + (l && l.value != null ? (a[2] === 1 ? n(l.value) / unitDiv() : l.value) : '') + '"><input type="checkbox" id="' + id + '_on"' + (l && l.on ? ' checked' : '') + '></div>'; };
        if (kind === 'new') {
            var I = inv(), opt = function (v, t, s) { return '<option value="' + v + '"' + (s ? ' selected' : '') + '>' + esc(t) + '</option>'; };
            h = '<div class="tdk-kv"><span>Trader</span><select id="e_tr">' + I.map(function (i) { return opt(i.id, i.short_name || i.name); }).join('') + '</select></div>' +
                '<div class="tdk-kv"><span>Account his orders go to</span><select id="e_ac"></select></div><div class="tdk-kv"><span>Book that follows him</span><select id="e_fo">' + opt('', 'none') + I.map(function (i) { return opt(i.id, i.short_name || i.name); }).join('') + '</select></div>' +
                '<div class="tdk-kv"><span>Its share of each order (×)</span><input id="e_x" inputmode="decimal" value="1.5"></div><div class="tdk-kv"><span>Tag on the trades</span><input id="e_tag" value=""></div>';
        }
        if (kind === 'new' || kind === 'may') h += '<div class="tdk-kv"><span>His login (Google email)</span><input id="e_em" type="email" autocapitalize="off" value="' + esc(S.params.login_email || '') + '"></div>' + (kind === 'may' ? chk('e_en', 'Orders for this desk', S.enabled) : '') + ALLOW.map(function (a) { return chk('e_a_' + a[0], a[1], S.params.allow[a[0]]); }).join('');
        if (kind === 'new' || kind === 'lim') h += LIM.map(function (a) { return lim('e_l_' + a[0], a, S.params.limits[a[0]]); }).join('');
        if (kind === 'books') h += S.books.map(function (b, i) {
            if (b.trader_id === S.params.trader_id) return '';
            var L = b.params.limits || {};
            return '<h3>' + esc(b.name) + '</h3><div class="tdk-kv"><span>Share of his order (×)</span><input id="e_b' + i + '_x" inputmode="decimal" value="' + b.factor + '"></div>' + lim('e_b' + i + '_o', LIM[0], L.order_value) + lim('e_b' + i + '_e', LIM[1], L.exposure) + chk('e_b' + i + '_on', 'Follows new orders', b.enabled && !b.params.paused);
        }).join('');
        var s = sheet('<h2>' + ({ may: 'What he may trade', lim: 'Limits', books: 'Books', 'new': 'Set up a desk' })[kind] + '</h2><div class="tdk-ed">' + h + '</div><div class="tdk-ch2"></div><div class="tdk-msg"></div><div class="tdk-f"><button class="tdk-b" data-x>Back</button><button class="tdk-b p" data-ok>Review</button></div>', 'ed');
        var v = function (id) { var e = q('#' + id, s); return e ? (e.type === 'checkbox' ? e.checked : e.value.trim()) : undefined; };
        if (kind === 'new') {
            var acs = async function () { var r = await fetch(window.SUPABASE_URL + '/rest/v1/investor_broker_accounts?select=id,investor_id,broker_id&is_active=eq.true', { headers: wmsHeaders() }); D.ibas = await r.json();
                var brk = function (a) { return String(((wmsRefData.brokerObjMap || {})[a.broker_id] || {}).broker_code || '').toUpperCase(); };
                q('#e_ac', s).innerHTML = D.ibas.filter(function (a) { return ['FYERS', 'MOSL'].indexOf(brk(a)) >= 0 && (window.__wmsLoginRows || []).some(function (l) { return l.investor_id === a.investor_id && l.broker_id === a.broker_id; }); }).map(function (a) { var i = wmsRefData.investorObjMap[a.investor_id] || {}; return '<option value="' + a.id + '">' + esc((i.short_name || i.name) + ' › ' + (brk(a) === 'FYERS' ? 'Fyers' : 'MOSL')) + '</option>'; }).join(''); };
            acs().catch(function () { q('.tdk-msg', s).textContent = 'The accounts could not be read.'; });
        }
        var readLim = function (id, a) { var x = v(id), on = v(id + '_on'), val = x === '' ? null : Number(String(x).replace(/,/g, '')) * (a[2] === 1 ? unitDiv() : 1); if (on && !(val > 0)) throw new Error(a[1] + ': enter a figure, or switch it off.'); return { on: on, value: val > 0 ? val : null }; };
        var collect = function () {
            var N = JSON.parse(JSON.stringify(S));
            if (kind === 'new' || kind === 'may') { N.params.login_email = v('e_em').toLowerCase(); ALLOW.forEach(function (a) { N.params.allow[a[0]] = v('e_a_' + a[0]); }); if (kind === 'may') N.enabled = v('e_en'); if (!/^[^@\s]+@[^@\s]+$/.test(N.params.login_email)) throw new Error('Enter his Google email.'); }
            if (kind === 'new' || kind === 'lim') LIM.forEach(function (a) { N.params.limits[a[0]] = readLim('e_l_' + a[0], a); });
            if (kind === 'books') N.books.forEach(function (b, i) { if (b.trader_id === N.params.trader_id) return; var x = Number(v('e_b' + i + '_x')); if (!(x > 0 && x <= 20)) throw new Error('The share must be a number above 0.'); b.factor = x; b.params = Object.assign({}, b.params, { limits: { order_value: readLim('e_b' + i + '_o', LIM[0]), exposure: readLim('e_b' + i + '_e', LIM[1]) }, paused: false }); b.enabled = v('e_b' + i + '_on'); });
            if (kind === 'new') {
                var a = (D.ibas || []).filter(function (x) { return x.id === v('e_ac'); })[0]; if (!a) throw new Error('Choose the account.');
                var nm = function (id) { var i = wmsRefData.investorObjMap[id]; return i.short_name || i.name; }, t = v('e_tr'), f = v('e_fo'), tags = v('e_tag') ? [v('e_tag')] : []; if (f === t) throw new Error('The book that follows cannot be the trader himself.');
                N.params.account = { iba_id: a.id, investor_id: a.investor_id, broker_id: a.broker_id }; N.params.trader_id = t; N.name = nm(t) + ' desk'; N.code = 'DESK-' + nm(t).toUpperCase().replace(/[^A-Z0-9]/g, '');
                N.books = [{ trader_id: t, name: nm(t), factor: 1, tags: tags, enabled: true, params: {} }]; if (f) { var x2 = Number(v('e_x')); if (!(x2 > 0)) throw new Error('Enter the share.'); var L2 = N.params.limits, mul = function (l) { return { on: l.on, value: l.value ? l.value * x2 : null }; }; N.books.push({ trader_id: f, name: nm(f), factor: x2, tags: tags, enabled: true, params: { limits: { order_value: mul(L2.order_value), exposure: mul(L2.exposure) } } }); }
            }
            return N;
        };
        var diff = function (a, b) {
            var o = [], show = function (l, k) { return l && l.on ? (LIM.filter(function (x) { return x[0] === k; })[0][2] === 1 ? "₹ '000 " + formatQuantity(n(l.value) / 1000) : n(l.value)) : 'off'; }, add = function (t, x, y) { if (String(x) !== String(y)) o.push([t, x, y]); }, yn = function (x) { return x ? 'on' : 'off'; };
            add('Orders for this desk', yn(a.enabled), yn(b.enabled)); add('His login', a.params.login_email || '-', b.params.login_email);
            ALLOW.forEach(function (k) { add(k[1], yn(a.params.allow[k[0]]), yn(b.params.allow[k[0]])); }); LIM.forEach(function (k) { add(k[1], show(a.params.limits[k[0]], k[0]), show(b.params.limits[k[0]], k[0])); });
            b.books.forEach(function (y, i) { var x = a.books[i]; if (!x) return; add(y.name + ': share', x.factor + ' ×', y.factor + ' ×'); add(y.name + ': one order', show((x.params.limits || {}).order_value, 'order_value'), show((y.params.limits || {}).order_value, 'order_value')); add(y.name + ': open exposure', show((x.params.limits || {}).exposure, 'exposure'), show((y.params.limits || {}).exposure, 'exposure')); add(y.name + ': follows new orders', yn(x.enabled && !x.params.paused), yn(y.enabled && !y.params.paused)); });
            return o;
        };
        var N = null;
        q('[data-x]', s).onclick = function () { if (N) { N = null; q('.tdk-ed', s).style.display = ''; q('.tdk-ch2', s).innerHTML = ''; q('[data-ok]', s).textContent = 'Review'; } else s.remove(); };
        q('[data-ok]', s).onclick = async function () {
            var m = q('.tdk-msg', s), b = this; m.textContent = '';
            try {
                if (!N) {
                    var x = collect(), L = x.params.limits, dl = old ? diff(old, x) : null; if (dl && !dl.length) throw new Error('Nothing has changed.');
                    N = x; q('.tdk-ed', s).style.display = 'none'; b.textContent = 'Save';
                    q('.tdk-ch2', s).innerHTML = (dl ? '<table class="tdk-t"><thead><tr><th class="l">Setting</th><th>Now</th><th>New</th></tr></thead><tbody>' + dl.map(function (r) { return '<tr><td class="l">' + esc(r[0]) + '</td><td>' + esc(r[1]) + '</td><td><b>' + esc(r[2]) + '</b></td></tr>'; }).join('') + '</tbody></table>'
                        : '<div class="tdk-p"><b>' + esc(x.name) + '</b> is created switched off. Check it on Controls, load his open positions, create his PIN, then switch it on.<br>Books: ' + x.books.map(function (k) { return esc(k.name) + ' ' + k.factor + ' ×'; }).join(' · ') + '</div>') +
                        (!L.exposure.on && !L.contracts.on ? '<div class="tdk-box am">Both open limits are off: nothing in WMS caps his total position. Only the broker\'s margin does.</div>' : '');
                    return;
                }
                b.disabled = true; var j = await api('settings', { desk_id: old ? D.id : null, confirm: true, settings: N }); if (!j.ok) throw new Error(String(j.error || 'not saved').replace(/^.*desk_save_settings: /, '').replace(/"[,}].*$/, ''));
                s.remove(); if (!old) { D.desks = null; D.id = j.strategy_id; } say('Saved. It applies from his next order.', 'success'); load();
            } catch (e) { m.textContent = e.message; b.disabled = false; }
        };
    }

    function countSheet(sec) {
        var c = contracts().filter(function (x) { return x.p.security_id === sec; })[0]; if (!c) return;
        var bad = c.lines.filter(function (x) { return !x.match; });
        ask('The desk and WMS differ · ' + name(c.p), '<table class="tdk-t"><thead><tr><th class="l"></th><th>Desk</th><th>WMS</th></tr></thead><tbody>' + bad.map(function (x) { return '<tr><td class="l">' + esc(x.trader ? D.desk.trader : bookName(x.book_id)) + '</td><td>' + lots(n(x.desk_lots)) + '</td><td>' + lots(n(x.wms_units) / n(x.lot_size)) + (x.trader && n(x.account_lots) !== n(x.wms_units) / n(x.lot_size) ? '<br><small>' + lots(n(x.account_lots)) + ' in this account</small>' : '') + '</td></tr>'; }).join('') +
            '</tbody></table><p>If WMS is right, set the desk to it. No trade is changed and no order is sent.</p><input class="tdk-in" id="tdkWhy" placeholder="Reason, for example: closed in the Fyers app">', 'Set the desk to WMS', async function (s) {
            var w = q('#tdkWhy', s).value.trim(); if (!w) throw new Error('Enter a reason.');
            for (var i = 0; i < bad.length; i++) { var j = await api('set_count', { confirm: true, book_id: bad[i].book_id, security_id: sec, reason: w }); if (!j.ok) return j; }
            return { ok: true };
        });
    }
    async function openingSheet() {
        var j = await api('opening'); if (!j.ok) { say(j.error, 'error'); return; }
        var t = '<table class="tdk-t"><thead><tr><th class="l">Book</th><th class="l">Contract</th><th>Lots</th><th>Entry</th></tr></thead><tbody>' + j.rows.map(function (r) { return '<tr><td class="l">' + esc(r.book) + '</td><td class="l">' + esc(bare(r.symbol)) + '</td><td>' + r.lots + '</td><td>' + px(r.price) + '</td></tr>'; }).join('') + '</tbody></table>';
        if (!j.rows.length) { say('He has no open F&O position in this account.', 'info'); return; }
        ask('Count his open positions on the desk', t + '<p>Check each contract against your F&O screen first. This runs once, before his first order. No trade is changed and no order is sent.</p>', 'Count these', function () { return api('opening', { commit: true, confirm: true }); });
    }
    function pinSheet() {
        ask(D.desk.pin.set ? 'Reset his PIN?' : 'Create his first PIN?', D.desk.pin.set ? 'The old PIN stops at once. The new one is shown once, for you to give him.' : 'It is shown once, for you to give him. It does not expire.', D.desk.pin.set ? 'Reset PIN' : 'Create PIN', async function (s) {
            var j = await api('pin_reset', { confirm: true }); if (!j.ok) return j;
            q('.tdk-s', s).innerHTML = '<h2>His PIN</h2><div class="tdk-pin">' + j.pin.slice(0, 3) + ' ' + j.pin.slice(3) + '</div><div class="tdk-p">Give it to him yourself. It is not shown again.</div><div class="tdk-f"><button class="tdk-b p">Done</button></div>';
            q('button', s).onclick = function () { s.remove(); load(); }; return 'stay';
        });
    }
    function changePin() {
        var i = function (id, l) { return '<label class="tdk-l">' + l + '<input class="tdk-in" id="' + id + '" type="password" inputmode="numeric" maxlength="6" autocomplete="off"></label>'; };
        ask('Change PIN', i('p0', 'PIN now') + i('p1', 'New PIN, 6 digits') + i('p2', 'New PIN again'), 'Change PIN', async function (s) {
            var a = q('#p1', s).value; if (!/^\d{6}$/.test(a)) throw new Error('The new PIN must be 6 digits.'); if (a !== q('#p2', s).value) throw new Error('The two new PINs are not the same.');
            var j = await api('change_pin', { pin: q('#p0', s).value, new_pin: a }); if (j.ok) say('Your PIN is changed.', 'success'); return j;
        });
    }

    // =====================================================================
    // The order sheet: one order at a time
    // =====================================================================
    var O = { c: null, side: 'BUY', mode: 'new', book: null, busy: false, pad: null, s: null, ref: null };
    function newRef() { var a = new Uint8Array(9); crypto.getRandomValues(a); return 'DESK-' + Date.now().toString(36) + '-' + Array.from(a).map(function (b) { return b.toString(36); }).join('').slice(0, 14); }
    function heldOf(sec) { var p = D.desk && D.desk.positions.filter(function (x) { return x.security_id === sec && (O.mode === 'follow' ? x.book_id === O.book && !x.trader : trader() || x.trader); })[0]; return p ? p : null; }
    async function order(o) {
        if (!D.desk) await load(); if (!D.desk) { say(D.err || 'The desk is not available.', 'error'); return; }
        O = Object.assign({ c: null, side: 'BUY', mode: 'new', book: null, lots: '', price: '', busy: false }, o || {});
        qa('.tdk-sheet.full').forEach(function (x) { x.remove(); });
        O.s = sheet('', 'full'); O.pad = null; paintOrder(); if (O.c) price(O.c.symbol); checkSaved();
    }
    function tabs() { return O.mode === 'follow' ? '' : '<div class="tdk-seg">' + [['new', 'New order'], ['my', trader() ? 'My orders' : 'Orders'], ['roll', 'Rollover']].map(function (x) { return '<button data-m="' + x[0] + '" class="' + (O.mode === x[0] ? 'on' : '') + '">' + x[1] + '</button>'; }).join('') + '</div>'; }
    function paintOrder() {
        var s = O.s, h = O.c ? heldOf(O.c.security_id) : null, hl = h ? n(h.desk_lots) : 0, all = h ? lotsOf(h) : 0, t = O.mode === 'follow' ? 'Close ' + bookName(O.book) : trader() ? 'Place an order' : 'Place for ' + D.desk.trader;
        var body;
        if (O.mode === 'roll') {
            var R = contracts().filter(function (c) { var l = c.lines.filter(function (x) { return trader() || x.trader; })[0]; return l && n(l.desk_lots) && !c.p.option_type; });
            body = R.length ? R.map(function (c) { var l = c.lines.filter(function (x) { return trader() || x.trader; })[0], k = Math.abs(n(l.desk_lots)); return '<div class="tdk-card"><div class="tdk-ct"><b>' + name(c.p) + '</b><span>' + (n(l.desk_lots) < 0 ? 'short ' : '') + lots(k) + '</span></div>' + near(c) + '<div class="tdk-kv"><span>Lots to roll to the next month</span><input class="tdk-in sm" inputmode="numeric" data-rl="' + c.p.security_id + '" value="' + k + '"><button class="tdk-b p" data-roll="' + c.p.security_id + '">Roll</button></div></div>'; }).join('') + '<p class="tdk-n">Both orders go at market price, in one step: this month is closed and the next month opened.</p>' : '<div class="tdk-card tdk-none">Nothing to roll.</div>';
        } else {
            body = '<div class="tdk-card tdk-of"><div class="tdk-bs"><button data-side="BUY" class="' + (O.side === 'BUY' ? 'b' : '') + '">BUY</button><button data-side="SELL" class="' + (O.side === 'SELL' ? 's' : '') + '">SELL</button></div>' +
                '<label class="tdk-l">Contract<div class="tdk-sy"><input class="tdk-in" id="tdkSy" autocomplete="off" autocapitalize="characters" placeholder="Search, e.g. RBLBANK or PNB 100 PE" value="' + (O.c ? name(O.c) : '') + '"' + (O.fixed ? ' readonly' : '') + '><div class="tdk-dd"></div></div></label><small class="tdk-sub"></small>' +
                '<div class="tdk-3"><label class="tdk-l">Lots<input class="tdk-in tdk-lots" data-rid="1" inputmode="' + (phone() ? 'none' : 'numeric') + '" value="' + O.lots + '"></label><label class="tdk-l">Qty<input class="tdk-in tdk-qty" readonly tabindex="-1"></label><label class="tdk-l">Price (0 = market)<input class="tdk-in tdk-px" data-rid="1" inputmode="' + (phone() ? 'none' : 'decimal') + '" value="' + O.price + '"></label></div>' +
                (O.c ? '<small>' + (all ? (O.mode === 'follow' ? bookName(O.book) + ' holds ' : trader() ? 'You hold ' : 'He holds ') + (all < 0 ? 'short ' : '') + lots(Math.abs(all)) + (hl !== all && O.mode !== 'follow' ? ', ' + Math.abs(hl) + ' on the desk' : '') : 'No open position in this contract') + '</small>' : '') + '<div class="tdk-kv v"><span>Value (' + unit() + ')</span><b class="tdk-val">-</b></div></div>' + (O.mode === 'follow' ? '' : '<div class="tdk-card"><h3>' + (trader() ? 'Your limits today' : 'His limits today') + ' <small>· ' + unit() + '</small></h3><div class="tdk-ms">' + limitsNow() + '</div></div>');
        }
        q('.tdk-s', s).innerHTML = '<div class="tdk-h"><button class="tdk-back" data-x aria-label="Back">' + (phone() ? '←' : '✕') + '</button><h2>' + esc(t) + '</h2><span class="tdk-live">LIVE</span></div>' + tabs() + '<div class="tdk-note"></div><div class="tdk-sb">' + body + '</div>' +
            (O.mode === 'roll' ? '' : '<div class="tdk-f foot"><button class="tdk-b" data-clear>Clear</button><button class="tdk-b p d" data-place>Place</button></div>');
        wireOrder(); sums2();
    }
    function limitsNow() { var d = D.desk, L = trader() ? d.limits : d.params.limits, u = trader() ? d.used : d.used[books().filter(function (b) { return b.trader; })[0].book_id]; return meter('Open exposure', u.exposure, L.exposure, true) + meter('Orders', u.orders_day, L.orders_day) + meter('Contracts', u.contracts, L.contracts); }
    function wireOrder() {
        var s = O.s;
        q('[data-x]', s).onclick = function () { if (!O.busy) { s.remove(); O.c = null; } };
        qa('[data-m]', s).forEach(function (b) { b.onclick = function () { if (O.busy) return; if (b.dataset.m === 'my') { s.remove(); D.page = phone() ? 'orders' : 'dash'; open(); return; } O.mode = b.dataset.m; paintOrder(); }; });
        qa('[data-side]', s).forEach(function (b) { b.onclick = function () { if (O.mode === 'follow') return; O.side = b.dataset.side; paintOrder(); }; });
        qa('[data-roll]', s).forEach(function (b) { b.onclick = function () { var k = Number(q('[data-rl="' + b.dataset.roll + '"]', s).value), c = contracts().filter(function (x) { return x.p.security_id === b.dataset.roll; })[0]; if (!(Number.isInteger(k) && k > 0)) { note('Enter whole lots.', 1); return; } confirm({ action: 'roll', security_id: c.p.security_id, lots: k }, 'Roll ' + lots(k) + ' to the next month', '<b>' + name(c.p) + '</b><br>This month is closed and the next month opened, both at market price.'); }; });
        var lo = q('.tdk-lots', s), pr = q('.tdk-px', s), sy = q('#tdkSy', s);
        if (!lo) return;
        lo.oninput = function () { var v = lo.value.replace(/,/g, ''); if (/^-/.test(v) && O.mode !== 'follow') { O.side = 'SELL'; v = v.replace('-', ''); qa('[data-side]', s).forEach(function (b) { b.className = b.dataset.side === 'SELL' ? 's' : ''; }); } O.lots = v; sums2(); };
        pr.oninput = function () { O.price = pr.value.replace(/,/g, ''); sums2(); };
        if (phone() && typeof wmsPhoneKeypad === 'function') {
            O.pad = wmsPhoneKeypad({ host: q('.tdk-s', s), boxes: [{ sel: '.tdk-lots', label: 'Lots', sign: false, next: '.tdk-px' }, { sel: '.tdk-px', label: 'Price (0 = market)', sign: false }] });
            [lo, pr].forEach(function (i) { i.addEventListener('focus', function () { O.pad.open(i); }); }); sy.addEventListener('focus', function () { O.pad.close(); });
        }
        var tm; if (!O.fixed) { sy.addEventListener('focus', function () { sy.select(); }); sy.oninput = function () { clearTimeout(tm); tm = setTimeout(function () { search(sy.value.trim()); }, 250); }; }
        q('[data-clear]', s).onclick = function () { if (O.busy) return; O.lots = ''; O.price = ''; if (!O.fixed) O.c = null; note(''); paintOrder(); };
        q('[data-place]', s).onclick = placeTap;
    }
    // The app's own search (Watchlist, Add Trade, Broker order): the contract list, and any option from the exchange.
    async function search(t) {
        var dd = q('.tdk-dd', O.s); if (!dd) return; if (t.length < 2) { dd.innerHTML = ''; return; }
        var out = [], P = trader() ? D.desk.allow : D.desk.params.allow, my = O.sq = (O.sq || 0) + 1;
        try {
            var o = typeof wmsParseOptionsQuery === 'function' ? wmsParseOptionsQuery(t) : null;
            if (o) { dd.innerHTML = '<i>Searching options…</i>'; var c = wmsBuildOptionsCandidates(o.underlying, o.strike, o.optionType, o.expiryHint), j = c.length ? await window.fyersCall({ action: 'quotes', symbols: c }) : null; put(j);
                ((j && j.d) || []).forEach(function (x) { if (x.v && x.v.lp > 0) { var sym = x.v.symbol || x.n, m = nfo(sym); out.push({ symbol: sym, name: wmsFormatOptionsDisplay(sym, o.underlying, o.strike, o.optionType), security_id: m ? m.id : null, lot_size: m ? n(m.lot_size) : lotOfUnder(o.underlying), option_type: o.optionType, strike: o.strike, sub: px(x.v.lp) }); } }); }
            else { if (!wmsRefData.securitiesNfoReady) await wmsLoadSecuritiesNfo(); wmsSearchSecurities(t).forEach(function (x) { if (!x._isNfo) return; if (x.expiry_date && x.expiry_date < today()) return; if (/^MCX:/.test(x.symbol) || x.exchange === 'MCX' ? !P.mcx : !P.nfo) return; out.push({ symbol: x.symbol, name: x.instrument_name || bare(x.symbol), security_id: x.id, lot_size: n(x.lot_size) || 1, option_type: x.option_type, strike: n(x.strike_price), sub: 'exp ' + dd2(x.expiry_date) }); }); }
        } catch (e) { dd.innerHTML = '<i>Search failed. Try again.</i>'; return; }
        if (my !== O.sq) return;
        dd.innerHTML = out.length ? out.slice(0, 30).map(function (x, i) { return '<button type="button" data-i="' + i + '">' + esc(x.name) + ' <small>' + esc(x.sub) + '</small></button>'; }).join('') : '<i>No match</i>';
        qa('button', dd).forEach(function (b) { b.onclick = function () { O.c = out[+b.dataset.i]; O.lots = ''; O.price = ''; note(''); paintOrder(); price(O.c.symbol); if (phone()) q('.tdk-lots', O.s).focus(); }; });
    }
    function dd2(d) { return d ? dd(d) + '-' + d.slice(2, 4) : ''; }
    function nfo(sym) { return ((window.wmsRefData && wmsRefData.securitiesNfo) || []).find(function (x) { return x.symbol === sym || bare(x.symbol) === bare(sym); }); }
    function lotOfUnder(u) { var f = ((window.wmsRefData && wmsRefData.securitiesNfo) || []).find(function (x) { return x.underlying_symbol === u && n(x.lot_size) > 1; }); return f ? n(f.lot_size) : 0; }
    async function price(sym) { if (!window.fyersCall) return; try { put(await window.fyersCall({ action: 'quotes', symbols: [sym] })); } catch (e) { /* shown as no live price */ } paintOrderPrice(); }
    function paintOrderPrice() { if (O.s && O.s.isConnected && O.c) sums2(); }
    function sums2() {
        var s = O.s, c = O.c; if (!s || !q('.tdk-val', s)) return;
        var k = parseInt(O.lots, 10) || 0, l = c ? lp(c.symbol) : 0, p = n(O.price) || l, sell = O.side === 'SELL' && c && c.option_type, h = c ? heldOf(c.security_id) : null;
        var opens = !h || !n(h.desk_lots) || (n(h.desk_lots) > 0) === (O.side === 'BUY') ? k : Math.max(0, k - Math.abs(n(h.desk_lots)));
        q('.tdk-sub', s).textContent = c ? (c.lot_size ? 'Lot ' + formatQuantity(c.lot_size) + ' · ' : '') + (l ? 'LTP ' + px(l) : 'no live price') : '';
        q('.tdk-qty', s).value = c && k && c.lot_size ? formatQuantity(k * c.lot_size) : '';
        q('.tdk-val', s).innerHTML = c && k && p && c.lot_size ? amt(k * c.lot_size * p) + (sell && opens ? '<br><small>counts as ' + amt(opens * c.lot_size * n(c.strike)) + ' (at the strike price)</small>' : '') : '-';
        var b = q('[data-place]', s); b.disabled = !(c && k > 0) || O.busy; b.textContent = c && k > 0 ? 'Place ' + O.side + ' ' + lots(k) : 'Place';
    }
    function note(t, bad, head) { var x = O.s && q('.tdk-note', O.s); if (x) x.innerHTML = t ? '<div class="tdk-box ' + (bad ? 'r' : 'am') + '">' + (head ? '<b>' + esc(head) + '</b><br>' : '') + esc(t) + '</div>' : ''; }
    function payload() { var c = O.c, p = n(O.price), b = { side: O.side, lots: parseInt(O.lots, 10), kind: p > 0 ? 'LIMIT' : 'MARKET', price: p > 0 ? p : null }; if (c.security_id) b.security_id = c.security_id; else b.symbol = c.symbol; if (O.mode === 'follow') b.book_id = O.book; return b; }
    async function placeTap() {
        if (O.busy || !O.c) return; if (O.pad) O.pad.close(); note(''); var b = payload();
        if (!Number.isInteger(b.lots) || b.lots <= 0) { note('Enter whole lots.', 1); return; }
        if (String(O.price).trim() && isNaN(Number(O.price))) { note('Enter the price as a number.', 1); return; }
        O.busy = true; sums2(); var r = null;
        try { r = O.mode === 'follow' ? { ok: true } : await api('check', b); } catch (e) { r = { ok: false, error: 'No answer from the server. Nothing was sent.' }; } finally { O.busy = false; sums2(); }
        if (!r.ok) { note(r.error, 1, 'Not sent'); return; }
        var L = r.lines && !trader() ? r.lines.map(function (l) { return esc(l.trader ? D.desk.trader : bookName(l.book_id)) + ' ' + l.lots; }).join(' · ') : '', c = O.c, k = lp(c.symbol);
        var what = r.close && r.open ? 'Closes ' + r.close + ' and opens ' + r.open + ' the other way.' : r.close ? 'Closes ' + lots(r.close) + '.' : '';
        confirm(Object.assign({ action: O.mode === 'follow' ? 'follow_close' : 'place' }, b), null, '<div class="tdk-big"><b class="' + (b.side === 'SELL' ? 'tdk-r' : 'tdk-g') + '">' + b.side + ' ' + lots(b.lots) + '</b> · ' + (b.price ? 'limit ' + px(b.price) : '<b>MARKET</b>') + '<br><b>' + name(c) + '</b>' + (c.lot_size ? ' · ' + formatQuantity(b.lots * c.lot_size) + ' qty' : '') + (k ? '<br><small>LTP ' + px(k) + '</small>' : '') + (what ? '<br><small>' + what + '</small>' : '') + (L ? '<br><small>' + L + '</small>' : '') + ((r.notes || []).length ? '<br><small class="tdk-am">' + esc(r.notes.join(' ')) + '</small>' : '') + '</div>');
    }
    function confirm(body, title, html) {
        var pin = trader(), s = sheet('<h2>' + (title || 'Send this order?') + '</h2>' + '<div class="tdk-p">' + html + '</div><label class="tdk-l">' + (pin ? 'Your order PIN' : 'Order password') + '<input class="tdk-in" id="tdkPin" type="password" autocomplete="off" ' + (pin ? 'inputmode="numeric" maxlength="6"' : '') + '></label><div class="tdk-msg"></div><div class="tdk-f"><button class="tdk-b" data-x>Back</button><button class="tdk-b p d" data-ok>' + (body.action === 'roll' ? 'Send both orders' : 'Send order') + '</button></div>', 'cf');
        var i = q('#tdkPin', s), ok = q('[data-ok]', s); setTimeout(function () { i.focus(); }, 60);
        q('[data-x]', s).onclick = function () { if (!O.busy) s.remove(); };
        i.onkeydown = function (e) { if (e.key === 'Enter') ok.click(); };
        ok.onclick = async function () {
            if (O.busy) return; if (!i.value) { q('.tdk-msg', s).textContent = pin ? 'Enter your PIN.' : 'Enter the order password.'; return; }
            O.busy = true; ok.disabled = true; q('.tdk-msg', s).textContent = 'Sending…';
            var r; try { r = await send(body, i.value, q('.tdk-msg', s)); } finally { O.busy = false; ok.disabled = false; i.value = ''; }
            if (r.ok) { s.remove(); O.lots = ''; O.price = ''; if (O.s) O.s.remove(); say(r.found ? 'It did reach WMS. See the orders.' : body.action === 'roll' ? 'Both orders are sent.' : 'Order sent.', 'success'); D.page = phone() ? 'orders' : 'dash'; if (D.df) D.df.setPreset('today'); open(); return; }
            if (r.code === 'pin_wrong' || r.code === 'password' || r.unsure) { q('.tdk-msg', s).textContent = r.error; i.focus(); return; }
            s.remove(); note(r.error, 1, 'Not sent'); load(true);
        };
    }
    // ---- sending, and what happens when the signal drops ----
    function saved() { try { return JSON.parse(localStorage.getItem(SENT) || 'null'); } catch (e) { return null; } }
    function save(p) { try { if (p) localStorage.setItem(SENT, JSON.stringify(p)); else localStorage.removeItem(SENT); return true; } catch (e) { return false; } }
    async function inList(ref, at) { var j = await api('orders', { from: day(new Date(at).toISOString()), to: null }, 9000); if (!j.ok) throw new Error('unread'); return j.orders.some(function (o) { return o.ref === ref || String(o.ref).indexOf(ref + '-') === 0; }); }
    async function look(p, say2) {
        for (var k = 0, miss = 0; k < 5 && miss < 12;) { say2.textContent = 'The signal dropped. Checking whether it was sent… do not send it again yet.'; try { if (await inList(p.ref, p.at)) return true; k++; } catch (e) { miss++; } await new Promise(function (r) { setTimeout(r, 2500); }); }
        return miss >= 12 ? null : false;
    }
    async function send(body, secret, m) {
        var key = JSON.stringify([D.id, body]), p = saved(), again = false;
        if (p) {
            var was = null; try { was = await inList(p.ref, p.at); } catch (e) { was = await look(p, m); }
            if (was === null) return { ok: false, unsure: true, error: 'No signal. Your last order could not be checked yet, so nothing new was sent.' };
            if (was) { save(null); if (p.key === key) return { ok: true, found: true }; return { ok: false, code: 'earlier', error: 'Your earlier order did go through. See the orders, then send this one if you still want it.' }; }
            if (p.key === key && Date.now() - p.at < 600000) again = true; else p = null;   // ten minutes on, it can no longer arrive
        }
        p = again ? p : { ref: newRef(), key: key, at: Date.now() };
        if (!save(p)) return { ok: false, error: 'This device could not save the order\'s reference, so nothing was sent.' };
        var r = null; try { r = await api(body.action, Object.assign({}, body, { ref: p.ref }, trader() ? { pin: secret } : { password: secret }), body.action === 'roll' ? 90000 : 40000); } catch (e) { r = null; }
        if (r && r.ok) { save(null); return r; }
        if (r && r.code === 'duplicate') { save(null); return { ok: true, found: true }; }
        if (r && r.http < 500) { save(null); return r; }                                  // a clear no: nothing was placed
        var f = await look(p, m);
        if (f) { save(null); return { ok: true, found: true }; }
        return { ok: false, unsure: true, error: f === null ? 'No signal. WMS could not check whether it was sent. Try again when you have signal; it cannot be placed twice.' : 'It was not sent. You can send it again; it cannot be placed twice.' };
    }
    async function checkSaved() {                                          // the app was closed in the middle of a send
        var p = saved(); if (!p) return; note('Checking your last order…');
        try { if (await inList(p.ref, p.at)) { save(null); note('Your last order did reach WMS. See the orders.'); } else if (Date.now() - p.at > 120000) { save(null); note('Your last order was not sent. Nothing was placed.', 1); } else note('Your last order is not in WMS so far. If you send it again, it cannot be placed twice.'); }
        catch (e) { note('No signal: your last order could not be checked. It is checked before anything new is sent.'); }
    }

    // =====================================================================
    // Taps
    // =====================================================================
    function rowOrder(k, sec, book) {
        var c = contracts().filter(function (x) { return x.p.security_id === sec; })[0]; if (!c) return;
        var con = { symbol: c.p.symbol, name: c.p.name, security_id: sec, lot_size: n(c.p.lot_size), option_type: c.p.option_type, strike: n(c.p.strike) };
        if (k === 'ROLL') return order({ mode: 'roll' });
        if (k === 'FOLLOW') { var f = c.lines.filter(function (x) { return x.book_id === book && !x.trader; })[0]; return order({ mode: 'follow', book: book, side: n(f.desk_lots) > 0 ? 'SELL' : 'BUY', lots: String(Math.abs(n(f.desk_lots))), c: con, fixed: true }); }
        var t = c.lines.filter(function (x) { return trader() || x.trader; })[0], h = n(t && t.desk_lots);
        order({ side: k, c: con, lots: h && (h > 0) !== (k === 'BUY') ? String(Math.abs(h)) : '' });      // against what he holds: his lots are filled in
    }
    function tap(e) {
        var b = e.target.closest('[data-p]'); if (b) { D.page = b.dataset.p; D.root.scrollTop = 0; draw(); if (D.page === 'orders') refreshOrders(); return; }
        b = e.target.closest('[data-t]'); if (!b) return; var t = b.dataset.t;
        if (t === 'leave') leave(); else if (t === 'again') { D.desks = null; load(); } else if (t === 'new') order();
        else if (t === 'open') { D.open = D.open === b.dataset.s ? null : b.dataset.s; draw(); }
        else if (t === 'row') rowOrder(b.dataset.k, b.dataset.s, b.dataset.b); else if (t === 'edit') edit(b.dataset.k); else if (t === 'count') countSheet(b.dataset.s);
        else if (t === 'pin') pinSheet(); else if (t === 'chpin') changePin(); else if (t === 'opening') openingSheet().catch(function (x) { say(x.message, 'error'); });
        else if (t === 'pause') { var on = !D.desk.params.paused; ask(on ? 'Pause new orders?' : 'Resume new orders?', on ? 'He can still close what he holds, and you can still place for him.' : 'He can place new orders again, within his limits.', on ? 'Pause' : 'Resume', function () { return api('pause', { paused: on, confirm: true }); }); }
        else if (t === 'cancel') { var id = b.dataset.c; ask('Cancel this order?', trader() ? 'What has not filled yet is cancelled.' : 'What has not filled yet is cancelled, for every book on it.', 'Cancel the order', async function () { var j = await api('cancel', { command_id: id }); if (j.ok) say('Cancel sent.', 'info'); return j; }, 1); }
    }
    function leave() { clearTimeout(D.timer); if (trader() || !D.fromAuto) { if (window.wmsPhoneShowHome) wmsPhoneShowHome(); } else if (window.wmsPhoneOpen) wmsPhoneOpen('automation'); }

    // =====================================================================
    // Where it lives
    // =====================================================================
    function style() { if (q('#tdk-css')) return; var s = el('style'); s.id = 'tdk-css'; s.textContent = CSS; document.head.appendChild(s); }
    function open() {
        style();
        if (phone()) {
            var c = document.getElementById('content-container'), p = q('.module-pane[data-pane="trader-desk"]', c);
            if (!p) { p = el('div', 'module-pane tdk-pane'); p.setAttribute('data-pane', 'trader-desk'); p.appendChild(el('div', 'tdk')); c.appendChild(p); p.addEventListener('click', tap); p.addEventListener('change', pick); }
            qa('#content-container .module-pane').forEach(function (x) { x.style.display = x === p ? '' : 'none'; });
            currentModule = null; document.body.classList.add('wms-ph-nobnav'); if (typeof wmsPhoneCloseStatements === 'function') wmsPhoneCloseStatements(); window.scrollTo(0, 0);
            D.root = p.firstChild;
        } else {
            var h = document.getElementById('tdk-root'); if (!h) return;
            if (!h.dataset.on) { h.dataset.on = 1; h.appendChild(el('div', 'tdk')); h.addEventListener('click', tap); h.addEventListener('change', pick); }
            D.root = h.firstChild; if (D.page === 'orders') D.page = 'dash';
        }
        draw(); load().then(firstPrices);
    }
    function pick(e) { if (e.target.dataset.t === 'pick') { D.id = e.target.value; D.desk = null; D.orders = null; draw(); load(); } }
    window.traderDeskOpen = open; window.traderDeskOrder = order;
    UP.addEventListener('change', function () { if (shown()) draw(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && shown() && Date.now() - D.readAt > 5000) load(true); });

    // Phone: a tile on Auto Trading (owner) or on Home (a trader). Desktop: the tab in automation.html.
    function tile(grid, desc, nm) {
        if (!grid || q('[data-tdk-tile]', grid)) return;
        var b = el('button', 'mh-tile', '<span class="mh-ico">🧑‍💼</span><span class="mh-name">' + nm + '</span><span class="mh-desc">' + desc + '</span>'); b.type = 'button'; b.setAttribute('data-tdk-tile', '1');
        b.addEventListener('click', function () { if (document.body.classList.contains('mh-early')) return; D.fromAuto = !trader(); D.page = 'dash'; open(); }); grid.appendChild(b);
    }
    function tiles() { if (!window.WMS_PHONE) return; if (trader()) tile(q('.mh-pane .mh-grid'), 'Orders · limits · PIN', 'My desk'); else if (owner()) tile(q('.automation-container > .mau-landing .mh-grid'), 'T1 and other traders', 'Trader Desk'); }

    // A trader's BUY / SELL / ROLL on an opened F&O position and on a watchlist row, in the places the owner's phone has them.
    function three(sym, held) {
        var b = el('div', 'wms-ra'); [['b', 'BUY'], ['s', 'SELL'], ['r', 'ROLL']].forEach(function (k) {
            if (k[1] === 'ROLL' && !(held && /FUT$/.test(sym))) return; var x = el('button', k[0], k[1]); x.type = 'button';
            x.addEventListener('click', async function (e) { e.stopPropagation(); style(); if (!D.desk) await load(); if (!D.desk) { say(D.err || 'The desk is not available.', 'error'); return; }
                var m = nfo(sym), c = m && contracts().filter(function (y) { return y.p.security_id === m.id; })[0]; if (k[1] === 'ROLL') return order({ mode: 'roll' }); if (c) return rowOrder(k[1], m.id);
                if (!m && !/(CE|PE|FUT)$/.test(sym)) { say('You can trade F&O only.', 'info'); return; }
                order({ side: k[1], c: { symbol: m ? m.symbol : /:/.test(sym) ? sym : 'NSE:' + sym, name: m ? m.instrument_name : bare(sym), security_id: m ? m.id : null, lot_size: m ? n(m.lot_size) : 0, option_type: m ? m.option_type : /CE$/.test(sym) ? 'CE' : /PE$/.test(sym) ? 'PE' : null, strike: m ? n(m.strike_price) : 0 } }); });
            b.appendChild(x); });
        b.addEventListener('click', function (e) { e.stopPropagation(); }); return b;
    }
    var wl = null;
    function rows() {
        if (!window.WMS_PHONE || !trader()) return; tiles();
        qa('#tr-fno-cards > .trm-row.trm-open[data-fno-ckey] + .trm-detail').forEach(function (d) {
            if (d.dataset.tdk) return; d.dataset.tdk = 1; var k = d.previousElementSibling.dataset.fnoCkey, j = k.lastIndexOf('|'), p = (window._trFnoLastPositions || []).find(function (x) { return x.underlying === k.slice(0, j); }), g = p && p.contractGroups[+k.slice(j + 1)];
            if (g && g.fullSymbol) { var m = nfo(g.fullSymbol); if (!m || !m.expiry_date || m.expiry_date >= today()) d.appendChild(three(m ? m.symbol : g.fullSymbol, g.openQty > 0)); }
        });
        if (wl) { var w = q('#trWlGrid .wl-security-row[data-item-id="' + wl + '"]'); if (w && !q('.wms-ra', w)) { var it = typeof trWlFindItem === 'function' && trWlFindItem(wl), s = it && (it._fyersSymbol || it.short_symbol); if (s && /(FUT|CE|PE)$/.test(s)) w.appendChild(three(s, false)); } }
    }
    document.addEventListener('click', function (e) {
        var w = e.target.closest && e.target.closest('#trWlGrid .wl-security-row'); if (!w || !window.WMS_PHONE || !trader() || e.target.closest('button, input, .wms-ra')) return;
        var id = w.dataset.itemId, was = wl; qa('#trWlGrid .wms-ra').forEach(function (x) { x.remove(); }); wl = was === id ? null : id; rows();
    });
    if (window.WMS_PHONE) (function watch() { var c = document.getElementById('content-container'); if (!c) { setTimeout(watch, 250); return; } new MutationObserver(function () { rows(); tiles(); }).observe(c, { childList: true, subtree: true }); rows(); tiles(); })();
    var tm0 = 0; (function t() { tiles(); if (++tm0 < 60) setTimeout(t, 500); })();

    var CSS = '.tdk{--t:#2b7a78;--ln:#e6eaf0;--mu:#64748b;color:#1f2937;font-size:13.5px;font-variant-numeric:tabular-nums;-webkit-text-size-adjust:100%}.tdk *{box-sizing:border-box}.tdk h2{font-size:20px;font-weight:700;margin:0}.tdk h3{font-size:14px;font-weight:700;margin:0 0 8px}.tdk small{color:var(--mu);font-weight:400;font-size:12px}.tdk p{margin:8px 0 0}' +
        '.tdk button,.tdk input,.tdk select{font-family:inherit;font-size:inherit}.tdk-mut{color:#9aa5b4!important}.tdk-g{color:#059669}.tdk-r{color:#dc2626}.tdk-am{color:#b45309}.tdk-n{color:var(--mu);font-size:12px}.tdk-n.c{text-align:center}' +
        '.tdk-h{display:flex;align-items:center;gap:10px;padding:4px 0 10px}.tdk-h i{flex:1}.tdk-back{border:0;background:none;font-size:26px!important;line-height:1;color:#4c51bf;padding:0 6px 2px 0;cursor:pointer}.tdk-h h2{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.tdk-pill{white-space:nowrap;font-size:12px;font-weight:600;color:#065f46;background:#d1fae5;border-radius:99px;padding:3px 10px}.tdk-pill:before{content:"● "}.tdk-pill.off{color:#475569;background:#e2e8f0}.tdk-pill.am{color:#92400e;background:#fef3c7}' +
        '.tdk-b{border:1px solid #cbd5e1;background:#fff;color:#1f2937;border-radius:9px;padding:8px 14px;font-weight:600;cursor:pointer;white-space:nowrap}.tdk-b.s{padding:5px 12px;color:var(--t);border-color:#b8d8d6;font-size:12.5px}.tdk-b.x{padding:3px 9px;font-size:12px;color:#b91c1c;border-color:#fecaca}.tdk-b.p{background:var(--t);border-color:var(--t);color:#fff}.tdk-b.p.d{background:#b91c1c;border-color:#b91c1c}.tdk-b:disabled{opacity:.45;cursor:default}' +
        '.tdk-tabs{display:flex;gap:22px;border-bottom:1px solid #dbe1e9;margin-bottom:14px}.tdk-tabs button{border:0;background:none;padding:8px 2px;color:var(--mu);font-weight:600;border-bottom:2px solid transparent;margin-bottom:-1px;cursor:pointer}.tdk-tabs .on{color:var(--t);border-color:var(--t)}' +
        '.tdk-card{background:#fff;border-radius:12px;padding:14px 16px;margin-bottom:12px;box-shadow:0 1px 2px rgba(20,30,45,.07)}.tdk-none{color:var(--mu);text-align:center;padding:22px 12px}.tdk-none .tdk-b{margin-top:10px}.tdk-ms{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}.tdk-m{border:1px solid var(--ln);border-radius:10px;padding:9px 12px;min-width:0}.tdk-m span{color:var(--mu);font-size:12px;font-weight:500}.tdk-m div{color:var(--mu)}.tdk-m div b{font-size:16px;color:#1f2937}.tdk-m div b.tdk-g{color:#059669}.tdk-m div b.tdk-r{color:#dc2626}' +
        '.tdk-m u{display:block;height:5px;border-radius:9px;background:#e6eaf0;margin:5px 0 4px;overflow:hidden}.tdk-m u.no{background:none}.tdk-m s{display:block;height:100%;background:var(--t);border-radius:9px}.tdk-m s.a{background:#d97706}.tdk-m s.r{background:#dc2626}' +
        '.tdk-x{overflow-x:auto;margin-top:12px}.tdk-t{width:100%;min-width:0!important;border-collapse:collapse;background:none;box-shadow:none}.tdk-t th{background:none;position:static;font-size:11px;text-transform:uppercase;letter-spacing:.03em;color:var(--mu);font-weight:600;text-align:right;padding:7px 9px;border-bottom:1px solid #dbe1e9;white-space:nowrap}.tdk-t td{text-align:right;padding:9px;border-bottom:1px solid var(--ln);white-space:nowrap}.tdk-t .l{text-align:left}.tdk-t th.c{text-align:center;background:#f6f8fc}.tdk-t td.z{background:#f8fafd}.tdk-t .tot td{font-weight:700;border-bottom:0}.tdk-t tbody tr[data-t]{cursor:pointer}.tdk-t td small{display:inline}.tdk-t.o td:last-child{white-space:normal;max-width:320px}.tdk-t.o td:last-child small{display:block}.tdk-t.s th{border:0;padding:4px 0 0}.tdk-t.s td{border:0;padding:3px 0}' +
        '.tdk-acts{display:flex;gap:8px;flex-wrap:wrap;margin-top:8px}.tdk-acts button{border:0;border-radius:9px;color:#fff;background:#64748b;font-weight:700;font-size:13px;padding:9px 18px;cursor:pointer}.tdk-acts .b{background:#059669}.tdk-acts .s{background:#dc2626}.tdk-acts .r{background:#4c51bf}.tdk-warn{border:0;background:#fef3c7;color:#b45309;border-radius:6px;padding:1px 7px;cursor:pointer}.tdk-exp{color:#b45309;font-size:12px;font-weight:600;white-space:normal}' +
        '.tdk-ct,.tdk-sum,.tdk-ch,.tdk-oh{display:flex;justify-content:space-between;align-items:center;gap:10px}.tdk-ct span{color:var(--mu);font-size:12.5px;white-space:nowrap}.tdk-ch h3,.tdk-oh h3{margin:0}.tdk-ch{margin-bottom:6px}.tdk-oh{margin-bottom:6px;flex-wrap:wrap}.tdk-o{border-top:1px solid var(--ln);padding:8px 0}.tdk-o>div{display:flex;justify-content:space-between;gap:10px}.tdk em{font-style:normal;font-size:11px;color:#4c51bf;background:#e8eaff;border-radius:5px;padding:1px 6px;font-weight:600}' +
        '.tdk-kv{display:flex;align-items:center;gap:12px;padding:5px 0}.tdk-kv>span:first-child{flex:1;min-width:0}.tdk-sw{width:46px;color:#9aa5b4;font-weight:600;font-size:12.5px;text-align:right;white-space:nowrap}.tdk-sw.on{color:#059669}.tdk-two{display:grid;grid-template-columns:1fr;gap:0 14px;align-items:start}.tdk.w .tdk-two{grid-template-columns:1fr 1fr}.tdk-box{border-left:3px solid #d97706;background:#fffbeb;border-radius:9px;padding:9px 12px;margin:0 0 10px;font-size:13px}.tdk-box.r{border-color:#dc2626;background:#fff5f5;color:#7f1d1d}' +
        '.tdk-sheet{position:fixed;inset:0;z-index:12000;background:rgba(15,23,42,.45);display:none;align-items:center;justify-content:center}.tdk-sheet.show{display:flex}.tdk-s{background:#fff;border-radius:14px;padding:18px;width:min(480px,94vw);max-height:92vh;overflow:auto;position:relative}.tdk-sheet h2{font-size:17px;margin-bottom:8px}.tdk-p{line-height:1.5}.tdk-msg{color:#b91c1c;font-size:13px;min-height:18px;margin-top:8px}.tdk-f{display:flex;gap:10px;margin-top:10px}.tdk-f .p{flex:1}.tdk-in{display:block;width:100%;margin:3px 0 0;border:1px solid #cbd5e1;border-radius:9px;padding:10px 11px;font-size:16px!important;background:#fff;color:#1f2937}.tdk-in.sm{width:74px}.tdk-in[readonly]{background:#f8fafc}.tdk-l{display:block;font-size:11.5px;font-weight:600;color:var(--mu);margin-top:8px}.tdk-pin{font-size:38px;font-weight:700;letter-spacing:.12em;text-align:center;padding:14px 0}' +
        '.tdk-ed input:not([type=checkbox]),.tdk-ed select{border:1px solid #cbd5e1;border-radius:8px;padding:7px 9px;width:150px;font-size:16px;text-align:right;background:#fff}.tdk-ed input[type=email],.tdk-ed select{width:210px;text-align:left}.tdk-ed input[type=checkbox]{width:19px;height:19px;accent-color:#059669}' +
        '.tdk-sheet.full .tdk-s{background:#f3f5f9;padding:14px 14px 0}.tdk-sheet.full .tdk-h h2{margin:0}.tdk-live{font-size:10px;font-weight:700;color:#b91c1c;background:#fee2e2;border-radius:99px;padding:2px 8px}.tdk-seg{display:flex;background:#e2e8f0;border-radius:10px;padding:3px;margin-bottom:10px}.tdk-seg button{flex:1;border:0;background:none;padding:8px;border-radius:8px;color:#475569;font-weight:600;cursor:pointer}.tdk-seg .on{background:#fff;color:#1f2937}.tdk-bs{display:flex;gap:8px}.tdk-bs button{flex:1;padding:10px;border:1px solid #cbd5e1;background:#fff;color:var(--mu);border-radius:9px;font-weight:700;cursor:pointer}.tdk-bs .b{background:#059669;border-color:#059669;color:#fff}.tdk-bs .s{background:#dc2626;border-color:#dc2626;color:#fff}' +
        '.tdk-3{display:grid;grid-template-columns:1fr 1.2fr 1.3fr;gap:8px}.tdk-3>*{min-width:0}.tdk-3 .tdk-in{text-align:right;padding:10px 8px}.tdk-3 .tdk-l{white-space:nowrap}.tdk-kv.v{border-top:1px solid var(--ln);margin-top:10px;padding-top:8px;text-align:right}.tdk-kv.v span{text-align:left}.tdk-sy{position:relative}.tdk-dd{position:absolute;left:0;right:0;top:100%;background:#fff;border-radius:9px;box-shadow:0 8px 24px rgba(15,23,42,.18);z-index:5;max-height:260px;overflow:auto}.tdk-dd button,.tdk-dd i{display:block;width:100%;text-align:left;border:0;background:none;padding:11px 12px;border-bottom:1px solid var(--ln);font-size:14px;color:#1f2937;cursor:pointer}.tdk-dd i{font-style:normal;color:var(--mu)}.tdk-big{background:#f8fafc;border:1px solid var(--ln);border-radius:10px;padding:10px 12px;line-height:1.55;font-size:15px}.tdk-f.foot{position:sticky;bottom:0;background:#fff;margin:0 -14px;padding:12px 14px;border-top:1px solid var(--ln)}' +
        '.tdk.ph{padding:8px 12px 110px}.tdk.ph h2{font-size:16px}.tdk.ph .tdk-h{padding:2px 0 8px}.tdk.ph .tdk-card{padding:11px 12px;margin-bottom:9px}.tdk.ph h3{font-size:12px;text-transform:uppercase;letter-spacing:.03em;color:var(--mu)}.tdk.ph h3 small{text-transform:none}.tdk.ph .tdk-ms{grid-template-columns:1fr 1fr;gap:9px 14px}.tdk.ph.w .tdk-ms{grid-template-columns:repeat(5,1fr)}.tdk.ph .tdk-m{border:0;padding:0}.tdk.ph .tdk-t td,.tdk.ph .tdk-t th{padding-left:5px;padding-right:5px}.tdk.ph .tdk-t.s td,.tdk.ph .tdk-t.s th{padding-left:0;padding-right:0}' +
        '.tdk-sheet.ph{padding:0;align-items:flex-end}.tdk-sheet.ph .tdk-s{width:100%;max-width:680px;border-radius:16px 16px 0 0;padding-bottom:calc(16px + env(safe-area-inset-bottom,0px))}.tdk-sheet.ph.cf{align-items:flex-start;padding-top:max(12vh,env(safe-area-inset-top,0px))}.tdk-sheet.ph.cf .tdk-s{border-radius:16px;margin:0 10px;width:auto;flex:1;padding-bottom:16px}.tdk-sheet.ph.full .tdk-s{height:100%;max-height:none;border-radius:0;padding-top:max(12px,env(safe-area-inset-top,0px));padding-bottom:0;display:flex;flex-direction:column;overflow:hidden}.tdk-sheet.ph.full .tdk-sb{flex:1;overflow:auto;min-height:0}.tdk-sheet.ph.full .foot{position:static;padding-bottom:calc(12px + env(safe-area-inset-bottom,0px))}.tdk-sheet.full .wms-kp{margin:0 -14px}';
})();
