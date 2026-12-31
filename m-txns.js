// ============================================================================
// m-txns.js — PHONE LAYER: Trading › Txns, view only
// ("Phone Txns Plan" v2, all decisions made and build OK'd by the owner, 30-Dec-2026)
// ----------------------------------------------------------------------------
// Loaded ONLY on phones (app.html WMS_PHONE gate); desktop never downloads it.
//
// HOW IT STAYS IDENTICAL TO DESKTOP
// • The desktop Transactions tab loads and draws exactly as it does on the desktop; on the phone it is
//   hidden and #mtx-root shows what it has drawn, as cards.
// • NO CALCULATION HERE (owner rule): quantity, traded price, net price, Net Amount, the count and the
//   order are copied from the desktop's own table. Time and the party names are plain fields of the trade.
// • Search, dates, filters, sort and "show hidden" are the desktop's own controls: the phone forwards the tap.
// • View only: no edit, hide, delete, contract note, bulk actions or Matching (they stay on the desktop).
// • If the desktop table changes shape, the desktop table is shown as is — the phone never guesses (F.13).
//
// PHONE ONLY: opens on Today every time (the full web app keeps its own last-used dates — see "Dates");
// 25 trades at a time; a date heading collapses its trades; a tapped trade opens inside its card.
// ============================================================================
(function () {
    var STEP = 25, COLS = 11, DATE_KEY = 'wms_txn_datefilter', KEEP_KEY = 'wms_txn_datefilter_wide';
    var M = { limit: STEP, open: null, shut: {}, sheet: null, pick: null, timer: null, day: '' };

    function byId(id) { return document.getElementById(id); }
    function q(s, r) { return (r || document).querySelector(s); }
    function qa(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
    function txt(el) { return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : ''; }
    function esc(s) { return String(s === null || s === undefined ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
    function phone() { return typeof wmsPhoneMode === 'function' ? wmsPhoneMode() : true; }
    function onTab() { var t = byId('tr-transactions'); return !!(t && t.classList.contains('active')); }
    function ready() { return !!(byId('trTx-list') && typeof trTxDateFilterInstance !== 'undefined' && trTxDateFilterInstance); }

    // ── Dates: the phone opens on Today; the full web app (phone turned sideways) keeps its own last choice ──
    // The desktop date picker remembers its choice in this browser. While the phone layout shows, that memory
    // is parked and reads "today"; it is put back when the full web app shows.
    function store(k, v) { try { if (v === null || v === undefined) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
    function read(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
    var TODAY = JSON.stringify({ preset: 'today', customFrom: null, customTo: null });
    function parkDates() { if (read(KEEP_KEY) === null) store(KEEP_KEY, read(DATE_KEY) || ''); store(DATE_KEY, TODAY); }
    function unparkDates() { var k = read(KEEP_KEY); if (k === null) return; store(DATE_KEY, k || null); store(KEEP_KEY, null); }
    function dayNow() { return new Date().toDateString(); }

    function reset() { M.limit = STEP; M.open = null; }

    // Each time the tab opens: Today, all dates open, first 25.
    function opened() {
        reset(); M.shut = {}; M.day = dayNow();
        if (typeof trTxViewMode !== 'undefined' && trTxViewMode === 'matching') {      // left on Matching in the full web app
            var l = q('#trTx-view-toggle [data-view="list"]'); if (l) l.click();
        }
        if (trTxDateFilterInstance.getPreset() !== 'today') trTxDateFilterInstance.setPreset('today');
        var box = q('.mtx-list'); if (box) box.scrollTop = 0;
        schedule();
    }

    // ── The page: a fixed top (search · dates · Filters) and the scrolling list ──
    function shell() {
        var host = byId('tr-transactions');
        if (!host) return null;
        var root = byId('mtx-root');
        if (root && root.parentNode === host) return root;
        root = document.createElement('div');
        root.id = 'mtx-root';
        root.innerHTML = '<div class="mtx-top"><label class="mtx-find"><span aria-hidden="true">🔍</span>'
            + '<input type="search" id="mtx-q" placeholder="Symbol or company" aria-label="Search symbol or company" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></label>'
            + '<span class="mtx-chip mtx-date"><span id="mtx-dlabel">Today</span> ▾<select id="mtx-dsel" aria-label="Dates"></select></span>'
            + '<button type="button" class="mtx-chip" id="mtx-fbtn" data-mtx="filters">Filters</button></div>'
            + '<div id="mtx-active"></div>'
            + '<div class="mtx-head"><span>Trade</span><span>Qty</span><span>Net price (₹)</span><span>Net amount</span></div>'
            + '<div class="mtx-list"></div>';
        host.appendChild(root);
        root.addEventListener('click', onClick);
        byId('mtx-q').addEventListener('input', function () {
            var d = byId('trTx-symbol-search'); if (!d) return;
            reset(); d.value = this.value; d.dispatchEvent(new Event('input', { bubbles: true }));
        });
        byId('mtx-dsel').addEventListener('change', function () { pickDates(this.value); });
        return root;
    }

    // The desktop's own two date lists (period and financial year) plus its Custom dates, in one drop-down.
    function dateSelects() { return qa('#trTx-date-filter select.wms-df-select'); }
    function pickDates(v) {
        var s = dateSelects(); if (s.length < 2) return;
        if (v === 'cur') return;
        if (v === 'custom') { paintDates(); openSheet('Custom dates', '', byId('trTx-date-filter')); return; }
        reset(); M.shut = {};
        var sel = v.indexOf('fy_') === 0 ? s[1] : s[0];
        if (sel === s[0]) s[1].value = 'fy_all';
        sel.value = v;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    function paintDates() {
        var s = dateSelects(), out = byId('mtx-dsel'), lab = byId('mtx-dlabel');
        if (s.length < 2 || !out || !lab) return;
        var preset = trTxDateFilterInstance.getPreset(), custom = q('#trTx-date-filter .wms-df-btn');
        var html = (preset === 'custom' ? '<option value="cur">' + esc(txt(custom)) + '</option>' : '') + '<optgroup label="Period">' + s[0].innerHTML.replace(/ selected(="")?/g, '') + '</optgroup><optgroup label="Financial year">'
            + qa('option', s[1]).filter(function (o) { return o.value !== 'fy_all'; }).map(function (o) { return '<option value="' + esc(o.value) + '">' + esc(txt(o)) + '</option>'; }).join('')
            + '</optgroup><optgroup label="Other"><option value="custom">Custom dates…</option></optgroup>';
        if (out._html !== html) { out.innerHTML = html; out._html = html; }
        if (preset === 'custom') { out.value = 'cur'; lab.textContent = txt(custom); return; }
        out.value = preset;
        lab.textContent = out.selectedIndex >= 0 ? txt(out.options[out.selectedIndex]) : 'All';
    }

    // ── Filters: the desktop's five pick-lists, segment, sort and show hidden ──
    function his() { return typeof window.wmsIsTrader === 'function' && window.wmsIsTrader(); }   // a trader's login: all trades are his own
    var LISTS = [['investor', 'Investor'], ['trader', 'Trader'], ['broker', 'Broker'], ['type', 'Type'], ['tag', 'Tag']];
    function pills(k) { return qa('#trTx-filter-' + k + ' .wms-pill[data-wms-id]'); }
    function picked(k) { return pills(k).filter(function (p) { return p.classList.contains('on'); }).map(txt); }
    function segment() { return q('#trTx-sec-filter .trTx-toggle-btn.active'); }
    function hiddenOn() { var c = byId('trTx-show-all'); return !!(c && c.checked); }
    function activeFilters() {
        var a = [];
        var s = segment(); if (s && s.dataset.sec !== 'all') a.push(txt(s).replace(' Only', ''));
        LISTS.forEach(function (l) { var p = picked(l[0]); if (p.length) a.push(l[1] + ': ' + p.join(', ')); });
        if (hiddenOn()) a.push('Hidden shown');
        return a;
    }
    function clearFilters() {
        reset();
        LISTS.forEach(function (l) { if (picked(l[0]).length) { var c = q('#trTx-filter-' + l[0] + ' .clear-link'); if (c) c.click(); } });
        var s = segment(), all = q('#trTx-sec-filter [data-sec="all"]'); if (s && all && s !== all) all.click();
        if (hiddenOn()) byId('trTx-show-all').click();
    }
    function seg(act, items, on) {
        return '<div class="mtx-seg">' + items.map(function (i) { return '<button type="button" data-mtx="' + act + '" data-v="' + i[0] + '" aria-pressed="' + (i[0] === on) + '"' + (i[0] === on ? ' class="on"' : '') + '>' + i[1] + '</button>'; }).join('') + '</div>';
    }
    function filterHtml() {
        if (M.pick) {
            var ps = pills(M.pick);
            var match = M.pick === 'tag' ? '<div class="mtx-fc"><div class="mtx-fl">Match' + seg('taglogic', [['OR', 'Any'], ['AND', 'All']], typeof trTxTagLogic !== 'undefined' ? trTxTagLogic : 'OR') + '</div></div>' : '';
            return match + '<div class="mtx-fc">' + (ps.length ? ps.map(function (p) {
                var on = p.classList.contains('on');
                return '<button type="button" class="mtx-fl mtx-opt' + (on ? ' on' : '') + '" data-mtx="pill" data-v="' + esc(p.getAttribute('data-wms-id')) + '" aria-pressed="' + on + '">' + esc(txt(p)) + '<i>' + (on ? '✓' : '') + '</i></button>';
            }).join('') : '<div class="mtx-fl">Nothing to choose</div>') + '</div>';
        }
        var s = segment(), dir = typeof trTxSortDirection !== 'undefined' && trTxSortDirection === 'asc' ? ' ▲' : ' ▼', col = typeof trTxSortColumn !== 'undefined' ? trTxSortColumn : 'date';
        var sorts = [['date', 'Date'], ['symbol', 'Symbol'], ['investor', 'Investor']].map(function (x) { return [x[0], x[1] + (x[0] === col ? dir : '')]; });
        return '<div class="mtx-fc"><div class="mtx-fl">Segment' + seg('segment', [['all', 'All'], ['eq', 'EQ'], ['fno', 'F&amp;O']], s ? s.dataset.sec : 'all') + '</div></div>'
            + '<div class="mtx-fc">' + LISTS.filter(function (l) { return !his() || l[0] === 'type' || l[0] === 'tag'; }).map(function (l) {
                var p = picked(l[0]);
                return '<button type="button" class="mtx-fl" data-mtx="list" data-v="' + l[0] + '">' + l[1] + '<i' + (p.length ? ' class="on"' : '') + '>' + (p.length ? esc(p.join(', ')) : 'All') + ' ›</i></button>';
            }).join('') + '</div>'
            + '<div class="mtx-fc"><div class="mtx-fl">Sort by' + seg('sort', sorts, col) + '</div>'
            + '<button type="button" class="mtx-fl" data-mtx="hidden" role="switch" aria-checked="' + hiddenOn() + '">Show hidden trades<span class="mtx-tg' + (hiddenOn() ? ' on' : '') + '"></span></button></div>';
    }
    function paintSheet() {
        if (!M.sheet || M.sheet.node) return;
        var t = M.pick ? LISTS.filter(function (l) { return l[0] === M.pick; })[0][1] : 'Filters';
        q('.mau-sheet-title', M.sheet.el).textContent = t;
        q('.mau-sheet-body', M.sheet.el).innerHTML = filterHtml();
    }
    function openSheet(title, body, node) {
        if (M.sheet) return;
        var el = document.createElement('div');
        el.className = 'mau-sheet mtx-sheet';
        el.innerHTML = '<div class="mau-sheet-head"><button type="button" class="mau-back" aria-label="Back">‹</button><div class="mau-sheet-title">' + title + '</div>'
            + (node ? '' : '<button type="button" class="mtx-clear" data-mtx="clear">Clear all</button>') + '<button type="button" class="mau-btn mst-done">Done</button></div><div class="mau-sheet-body">' + body + '</div>';
        document.body.appendChild(el);
        M.sheet = { el: el, node: node || null, parent: node ? node.parentNode : null, next: node ? node.nextSibling : null };
        if (node) {
            q('.mau-sheet-body', el).appendChild(node);
            var c = q('.wms-df-btn', node); if (c && !q('.wms-df-popover', node)) setTimeout(function () { c.click(); }, 0);   // straight to From / To
        }
        q('.mau-back', el).addEventListener('click', function () { if (M.pick) { M.pick = null; paintSheet(); } else closeSheet(); });
        q('.mst-done', el).addEventListener('click', closeSheet);
        if (node) node.addEventListener('click', applied, true);   // capture: the desktop's Apply stops the tap going further
        el.addEventListener('click', onClick);
    }
    function applied(e) { if (e.target.closest('.wms-df-popover-apply')) { reset(); M.shut = {}; setTimeout(closeSheet, 0); } }   // Apply also closes the sheet
    function closeSheet() {
        var s = M.sheet; if (!s) return;
        if (s.node) s.node.removeEventListener('click', applied, true);
        M.sheet = null; M.pick = null;
        if (s.node && s.parent && s.parent.isConnected) s.parent.insertBefore(s.node, s.next && s.next.parentNode === s.parent ? s.next : null);
        s.el.remove();
        schedule();
    }

    // ── The list ──
    function di(k, v) { return '<div><i>' + k + '</i><b>' + v + '</b></div>'; }
    function card(tr, sortedByDate) {
        var td = tr.children, id = tr.dataset.txnId, badge = q('.trTx-type-badge', td[4]);
        var t = (typeof trTransactions !== 'undefined' && trTransactions.find(function (x) { return String(x.id) === id; })) || {};
        var small = q('span', td[3]), name = small ? txt(small) : txt(td[3]), sym = small ? txt(td[3].firstChild) : txt(td[3]);
        var type = txt(badge), party = his() ? '' : txt(td[2]).replace(/ > /g, ' › '), tags = qa('.tag-pill', td[9]).map(txt);
        var qty = td[5].innerHTML, px = td[6].innerHTML, net = td[7].innerHTML, amt = td[8].innerHTML, on = M.open === id;
        var h = '<div class="mtx-c' + (on ? ' open' : '') + (tr.classList.contains('trTx-hidden-row') ? ' hid' : '') + '">'
            + '<button type="button" class="mtx-r" data-mtx="trade" data-v="' + esc(id) + '" aria-expanded="' + on + '">'
            + '<span class="mtx-n"><span>' + esc(name) + '</span><em style="' + esc(badge ? badge.getAttribute('style') : '') + '">' + esc(type) + '</em></span>'
            + '<span class="mtx-v w">' + qty + '</span><span class="mtx-v w px">' + net + '</span><span class="mtx-v">' + amt + '</span>'
            + '<span class="mtx-l2 nw"><span class="mtx-s">' + qty + ' @ ' + net + (sortedByDate ? '' : ' · ' + esc(txt(td[1]))) + '</span><span class="mtx-s p">' + esc(party) + '</span></span>'
            + '<span class="mtx-s w">' + esc(party + (sortedByDate ? '' : ' · ' + txt(td[1])) + (tags.length ? ' · ' + tags.join(', ') : '')) + '</span></button>';
        if (on) {
            var inv = t.investor_id ? trInvName(t.investor_id) : '';
            h += '<div class="mtx-d"><div class="mtx-g">' + di('Date', esc(txt(td[1]))) + di('Time', esc(String(t.transaction_time || '-').slice(0, 5)))
                + (his() ? '' : di('Investor', esc(inv || '-')) + di('Trader', esc((t.trader_id ? trInvName(t.trader_id) : inv) || '-'))
                    + di('Broker', esc((t.broker_id ? trBrkCode(t.broker_id) : '') || '-'))) + di('Qty', qty)
                + di('Traded price', px) + di('Net price', net) + di('Net amount', amt) + di('Symbol', esc(sym)) + '</div>'
                + (tags.length ? '<div class="mtx-t">' + tags.map(function (x) { return '<em>' + esc(x) + '</em>'; }).join('') + '</div>' : '') + '</div>';
        }
        return h + '</div>';
    }
    function countText() {   // the desktop's own "Showing 5 of 3201 transactions"
        return txt(byId('trTx-count')).replace(/^Showing /, '').replace(/ transactions$/, ' trades').replace(/\d{4,}/g, function (n) { return n.replace(/\B(?=(\d{3})+$)/g, ','); });
    }
    function render() {
        if (!phone() || !onTab()) return;
        var root = shell(), host = byId('tr-transactions');
        if (!root) return;
        var box = q('.mtx-list', root);
        if (!ready()) { box.innerHTML = '<div class="mtx-empty">' + (q('#tr-transactions-container [style*="dc2626"]') ? 'Trades could not be loaded. Refresh the app.' : 'Loading trades…') + '</div>'; return; }
        paintDates(); paintSheet();
        var d = byId('trTx-symbol-search'), mine = byId('mtx-q');
        if (d && mine && document.activeElement !== mine && mine.value !== d.value) mine.value = d.value;
        var act = activeFilters(), fb = byId('mtx-fbtn');
        fb.textContent = 'Filters' + (act.length ? ' · ' + act.length : ''); fb.classList.toggle('on', act.length > 0);
        byId('mtx-active').innerHTML = act.length ? '<button type="button" data-mtx="clear">' + esc(act.join(' · ')) + ' &nbsp;✕</button>' : '';

        var rows = qa('#trTx-list > tr[data-txn-id]');
        var odd = rows.length > 0 && rows[0].children.length !== COLS;
        host.classList.toggle('mtx-fallback', odd);
        if (odd) return;                                   // the desktop table shows as is (m-styles.css)
        if (!rows.length) {
            var none = typeof trTransactions !== 'undefined' && trTransactions.length === 0;
            var today = trTxDateFilterInstance.getPreset() === 'today' && !act.length && !(mine && mine.value);
            box.innerHTML = '<div class="mtx-empty">' + (none ? 'Loading trades…' : today ? 'No trades today.<br>Pick a longer period above.' : 'No trades match.') + '</div>';
            return;
        }
        var byDate = trTxSortColumn === 'date', last = null, first = true, h = '', count = '<span>' + esc(countText()) + '</span>';
        if (!byDate) { h += '<div class="mtx-day plain"><b></b>' + count + '</div>'; }
        rows.slice(0, M.limit).forEach(function (tr) {
            if (byDate) {
                var hid = tr.classList.contains('trTx-hidden-row'), day = txt(tr.children[1]), key = (hid ? 'h ' : '') + day;
                if (key !== last) {
                    last = key;
                    h += '<button type="button" class="mtx-day" data-mtx="day" data-v="' + esc(key) + '" aria-expanded="' + !M.shut[key] + '"><b>' + (M.shut[key] ? '▸' : '▾') + ' ' + (hid ? 'Hidden · ' : '') + esc(day) + '</b>' + (first ? count : '') + '</button>';
                    first = false;
                }
                if (M.shut[key]) return;
            }
            h += card(tr, byDate);
        });
        if (rows.length > M.limit) h += '<button type="button" class="mau-more" data-mtx="more">Show more (' + M.limit + ' of ' + rows.length + ')</button>';
        box.innerHTML = h;
    }
    function schedule() {
        if (M.timer) return;
        M.timer = setTimeout(function () { M.timer = null; render(); }, 30);
    }

    function onClick(e) {
        var b = e.target.closest('[data-mtx]'); if (!b) return;
        var a = b.getAttribute('data-mtx'), v = b.getAttribute('data-v'), el;
        if (a === 'trade') M.open = M.open === v ? null : v;
        else if (a === 'day') M.shut[v] = !M.shut[v];
        else if (a === 'more') M.limit += STEP;
        else if (a === 'filters') { M.pick = null; openSheet('Filters', filterHtml()); return; }
        else if (a === 'clear') clearFilters();
        else if (a === 'list') { M.pick = v; paintSheet(); q('.mau-sheet-body', M.sheet.el).scrollTop = 0; return; }
        else if (a === 'segment') { reset(); el = q('#trTx-sec-filter [data-sec="' + v + '"]'); if (el) el.click(); }
        else if (a === 'hidden') { reset(); el = byId('trTx-show-all'); if (el) el.click(); }
        else if (a === 'sort') { reset(); if (typeof trTxSort === 'function') trTxSort(v); }      // same column again = reverse, as on the desktop
        else if (a === 'taglogic') { reset(); el = q('#trTx-filter-tag input[name="trTx-tag-logic"][value="' + v + '"]'); if (el) { el.checked = true; el.dispatchEvent(new Event('change', { bubbles: true })); } }
        else if (a === 'pill') {
            reset();
            el = pills(M.pick).filter(function (p) { return p.getAttribute('data-wms-id') === v; })[0];
            if (el) el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));          // the desktop pick-list reacts to mousedown
            var top = q('.mau-sheet-body', M.sheet.el).scrollTop; paintSheet(); q('.mau-sheet-body', M.sheet.el).scrollTop = top;
        }
        render();
    }

    // ── Wiring: follow the desktop tab (opened / closed / redrawn) ──
    var tabObs = null, listObs = null;
    function watchList() {
        var l = byId('trTx-list'), c = byId('trTx-count');
        if (!l || !c || l._mtx) return;
        l._mtx = true;
        listObs = new MutationObserver(schedule);
        listObs.observe(l, { childList: true });
        listObs.observe(c, { childList: true, characterData: true, subtree: true });
    }
    function onTabChange() {
        if (!phone()) return;
        if (!onTab()) { closeSheet(); parkDates(); return; }      // closed: next opening starts on Today again
        render();
        var n = 0;
        (function wait() {
            if (!onTab()) return;
            if (ready()) { watchList(); opened(); return; }
            if (++n < 240) setTimeout(wait, 60); else render();
        })();
    }
    function hook() {
        var t = byId('tr-transactions');
        if (!t) return false;
        if (t._mtx) return true;
        t._mtx = true;
        if (tabObs) tabObs.disconnect();
        tabObs = new MutationObserver(onTabChange);
        tabObs.observe(t, { attributes: true, attributeFilter: ['class'] });
        if (onTab()) onTabChange();
        return true;
    }
    if (phone()) parkDates(); else unparkDates();
    if (!hook()) {
        var bodyObs = new MutationObserver(function () { if (hook()) bodyObs.disconnect(); });
        bodyObs.observe(document.documentElement, { childList: true, subtree: true });
    }
    window.addEventListener('wms-mode-change', function (e) {
        var ph = !!(e.detail && e.detail.phone);
        if (!ph) { closeSheet(); unparkDates(); return; }          // full web app: the desktop tab, with its own controls back in place
        parkDates();
        if (onTab() && ready()) { watchList(); opened(); }
    });
    // The app stays in memory overnight: "Today" must mean the new day.
    document.addEventListener('visibilitychange', function () {
        if (document.hidden || !phone() || !onTab() || !ready()) return;
        if (M.day !== dayNow() && trTxDateFilterInstance.getPreset() === 'today') opened();
    });
})();
