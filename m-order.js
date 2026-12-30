// ============================================================================
// m-order.js — PHONE LAYER: Live order (the Broker order window, laid out for the phone)
// (Phone Broker Order Plan v2, release 1, owner OK on the pictures 30-Dec-2026)
// ----------------------------------------------------------------------------
// Loaded ONLY on phones (app.html WMS_PHONE gate). The desktop window's own file (broker-order-modal.js) is
// NOT edited for the phone: this file opens that window and works it from outside. Rows, grouping, margin,
// charges, the rollover list, sending and Today's orders are the desktop's own code and figures; m-styles.css
// lays them out. This file adds, on the phone layout only:
//   • the red ₹ button — for the owner's login only (the server refuses everyone else as well);
//   • one card per order: the one being filled is open, the others shrink to one line; ⧉ copy, + blank order;
//   • the calculator keypad for lots, quantity and price (m-keypad.js; minus = sell);
//   • BUY / SELL / ROLL on an opened Portfolio holding, F&O position or Watchlist row (release 2);
//   • the confirm sheet: every order that goes to the broker, from the desktop's own plan (BOM_STATE.lastPlan);
//   • the lost-signal check: the order's reference is saved on the phone BEFORE it is sent. If no clear answer
//     comes back, the queue is searched for it; a re-send carries the SAME reference, which the server refuses
//     to place twice.
// SWITCH-OFF: set LIVE_ORDERS_ON to false — the ₹ button goes away on every phone; the desktop is not affected.
// ============================================================================
(function () {
    'use strict';
    var LIVE_ORDERS_ON = true;

    function byId(id) { return document.getElementById(id); }
    function q(s, r) { return (r || document).querySelector(s); }
    function qa(s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); }
    function phone() { return typeof wmsPhoneMode === 'function' ? wmsPhoneMode() : true; }
    function esc(t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
    function B() { return window.BOM_STATE; }
    function el(tag, cls, html) { var e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
    function isOpen() { var o = byId('bomOverlay'); return !!(o && o.classList.contains('show')); }

    // ---- who may use it ----
    function allowed() {
        var email = window.currentUser && window.currentUser.email;
        return LIVE_ORDERS_ON && !!email && typeof WMS_OWNER_EMAIL !== 'undefined' && String(email).toLowerCase() === WMS_OWNER_EMAIL;
    }
    var webBtnWired = false;
    function paintAccess() {
        var ok = allowed();
        document.documentElement.classList.toggle('wms-live-orders', ok);
        // Duo opened sideways (full web app): the desktop's own order button, which the desktop file hides on phones.
        var wb = byId('trBrokerOrderBtn');
        if (wb) {
            wb.style.display = ok ? '' : 'none';
            if (ok && !webBtnWired) { webBtnWired = true; wb.addEventListener('click', openOrders); }
        }
        return ok;
    }
    function openOrders() {
        if (!allowed() || typeof bomOpen !== 'function') return;
        bomOpen();                       // creates the window on first use, then loads accounts
        wire();
        checkSaved();
    }
    window.wmsPhoneLiveOrder = openOrders;
    var accTries = 0;
    (function waitUser() { paintAccess(); accTries++; if (!(window.currentUser && byId('trBrokerOrderBtn')) && accTries < 480) setTimeout(waitUser, 250); })();
    window.addEventListener('wms-mode-change', paintAccess);

    // ---- names, from the app's own lists ----
    function instrument(sym) { return ((window.wmsRefData && wmsRefData.securitiesNfo) || []).find(function (x) { return x.symbol === sym; }); }
    function label(o) { var s = instrument(o.symbol); return (s && s.instrument_name) || o.display || o.symbol || ''; }
    function who(id) {
        var t = B().traders.find(function (x) { return x.id === id; });
        if (t) return t.name;
        var i = ((window.wmsRefData && wmsRefData.investorObjMap) || {})[id];
        return i ? (i.short_name || i.name) : '?';
    }
    function lotsWord(n) { return n + (Number(n) === 1 ? ' lot' : ' lots'); }
    function acctName() {
        var a = B().acct; if (!a) return '';
        return (a.investor_short || a.account) + ' › ' + brokerName();
    }
    function brokerName() { var a = B().acct; return a && a.broker_code === 'FYERS' ? 'Fyers' : (a ? a.broker_code : 'the broker'); }

    // =====================================================================
    // Window set-up (once): back button, + button, keypad, confirm sheet, watchers
    // =====================================================================
    var wired = false, active = null, pad = null;
    var BIO = { kind: 'none', saved: false, typed: false, used: false, busy: false, keep: true, hint: '' };      // Touch ID / Face ID, below
    function closeKeys() { if (pad) pad.close(); }
    function wire() {
        var ov = byId('bomOverlay');
        if (wired || !ov) return;
        wired = true;
        var head = q('.bom-h', ov), back = el('button', 'bom-m-only bom-m-back', '←');
        back.type = 'button'; back.setAttribute('aria-label', 'Back');
        back.addEventListener('click', function () { window.wmsPhoneOrderBack(); });
        head.insertBefore(back, head.firstChild);

        var add = el('button', 'bom-m-only bom-m-add', '+ Add another order');
        add.type = 'button'; add.addEventListener('click', function () { addFrom(null); });
        byId('bomAddRow').parentNode.appendChild(add);

        var pw = byId('bomPw'), dim = el('div', 'bom-m-only bom-m-dim');
        pw.parentNode.insertBefore(dim, pw);
        pw.insertBefore(el('div', 'bom-m-only bom-m-confirm'), pw.firstChild);
        pw.appendChild(el('div', 'bom-m-only bom-m-pwmsg'));
        bioWire(pw);
        q('.bom-m', ov).appendChild(el('div', 'bom-m-only bom-m-net'));
        pad = wmsPhoneKeypad({ host: q('.bom-m', ov), boxes: [
            { sel: '.bom-lots', label: 'Lots', sign: true, next: '.bom-px' },              // lots fill the quantity by themselves
            { sel: '.bom-qty', label: 'Qty', sign: true, next: '.bom-px' },
            { sel: '.bom-px', label: 'Price (0 = market)', sign: false }],
            side: function (i) { return q('#bomRows .bom-side[data-rid="' + i.dataset.rid + '"]'); } });
        var note = el('div', 'bom-m-only bom-m-notice');
        byId('bomNew').insertBefore(note, byId('bomNew').firstChild);

        var kids = { childList: true };
        new MutationObserver(cards).observe(byId('bomRows'), kids);
        new MutationObserver(orderNames).observe(byId('bomOrders'), kids);
        new MutationObserver(folds).observe(byId('bomMargin'), kids);
        new MutationObserver(folds).observe(byId('bomCharges'), kids);
        new MutationObserver(todayCards).observe(byId('bomToday'), kids);
        // Once a cancel is sent its button is no longer waiting for the second tap. The desktop leaves it marked as waiting,
        // which holds every later refresh of the list (owner, 30-Dec-2026: cancelled and new orders did not show).
        new MutationObserver(function () {
            qa('#bomToday .bom-cxl.ask').forEach(function (b) { if (b.disabled && b.textContent === 'Cancel sent') b.classList.remove('ask'); });
        }).observe(byId('bomToday'), { childList: true, subtree: true });
        new MutationObserver(footMsg).observe(byId('bomFootNote'), { childList: true, attributes: true, attributeFilter: ['class'] });
        var shown = false;                                     // only when the sheet opens or closes, not on every class change
        new MutationObserver(function () { var s = pw.classList.contains('show'); if (s === shown) return; shown = s; if (s) openConfirm(); else { bioReset(); restoreButtons(); } })
            .observe(pw, { attributes: true, attributeFilter: ['class'] });
        byId('bomRows').addEventListener('input', function (e) { if (phone()) { sideOf(e.target.closest('tr')); } });
        byId('bomRows').addEventListener('click', rowClick);
        ov.addEventListener('focusin', focusIn);
        ov.addEventListener('focusout', focusOut);
        ov.addEventListener('pointerdown', function () { lastTap = Date.now(); }, true);
        qa('.bom-box', ov).forEach(function (b, i) {
            if (!i) return;
            b.insertBefore(el('div', 'bom-m-only bom-m-fold'), b.firstChild).addEventListener('click', function () { b.classList.toggle('bom-m-openbox'); });
        });
        redo();
    }

    function redo() { cards(); orderNames(); folds(); todayCards(); footMsg(); }

    // Phone layout ⇄ full web app (Duo opened sideways): the same window and the same rows; only the dressing changes.
    window.addEventListener('wms-mode-change', function () {
        if (!wired) return;
        closeKeys();
        if (phone()) redo();
        else {
            qa('#bomRows .bom-m-sum, #bomRows .bom-m-copy, #bomRows .bom-m-x').forEach(function (n) { n.remove(); });
            qa('#bomRows tr').forEach(function (tr) {
                var r = rowOf(tr); tr.classList.remove('bom-m-line');
                var s = q('.bom-sym-in', tr); if (s && r) s.value = r.display || r.symbol;
                numeric(tr, false);
            });
        }
        restoreButtons();
        if (B().tab === 'today' && isOpen()) q('#bomOverlay .bom-tab[data-tab="today"]').click();
    });

    // The iPhone keyboard covers the bottom of the page: keep the window above it.
    function keyboard() {
        var ov = byId('bomOverlay'), vv = window.visualViewport;
        if (!ov || !vv) return;
        var hid = phone() ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;   // screen-geometry
        ov.style.setProperty('--bom-kb', (hid > 60 ? hid : 0) + 'px');
        ov.classList.toggle('bom-m-kb', hid > 60);
    }
    if (window.visualViewport) { visualViewport.addEventListener('resize', keyboard); visualViewport.addEventListener('scroll', keyboard); }

    // Coming back to the app: renew the sign-in, then read the balance and the prices again.
    document.addEventListener('visibilitychange', function () {
        if (document.hidden || !wired || !isOpen() || !phone()) return;
        Promise.resolve(typeof wmsEnsureFreshAuth === 'function' ? wmsEnsureFreshAuth() : null).then(function () {
            if (B().tab !== 'today' && window.bomRefreshFunds) bomRefreshFunds();
            if (byId('bomPw').classList.contains('show')) openConfirm();
        });
    });

    // Back: keypad → confirm sheet → the window. Never sends or cancels anything.
    window.wmsPhoneOrderBack = function () {
        if (!isOpen()) return false;
        if (busy || BIO.busy) return true;                       // sending or checking: stay
        if (pad && pad.isOpen()) { closeKeys(); return true; }
        if (byId('bomPw').classList.contains('show')) { byId('bomPwCancel').click(); return true; }
        bomClose();
        return true;
    };
    window.wmsPhoneOrderOpen = isOpen;
    // The WMS logo stays in view beside this screen on the folded Duo: it goes Home from here too (owner, 30-Dec-2026).
    // This runs before the logo's own tap (m-home.js), which then shows Home. Mid-send it does nothing, as Back.
    document.addEventListener('click', function (e) {
        if (!isOpen() || !phone() || !e.target.closest('.logo-section h1')) return;
        if (busy || BIO.busy) { e.stopPropagation(); e.preventDefault(); return; }
        closeKeys();
        bomClose();
    }, true);

    // =====================================================================
    // Order cards
    // =====================================================================
    function rowOf(tr) { var id = tr && Number(tr.dataset.rid); return B().rows.find(function (r) { return r.id === id; }); }
    function sideOf(tr) {
        var r = rowOf(tr); if (!r) return;
        var s = r.qty < 0 ? 'SELL' : r.qty > 0 ? 'BUY' : (r.forceSide || '');
        if (s) tr.setAttribute('data-m-side', s); else tr.removeAttribute('data-m-side');
    }
    function numeric(tr, on) {      // the app's keypad instead of the iPhone's, on the phone layout only
        [['.bom-lots', 'numeric'], ['.bom-qty', null], ['.bom-px', 'decimal']].forEach(function (p) {
            var i = q(p[0], tr); if (!i) return;
            if (on) i.setAttribute('inputmode', 'none');
            else if (p[1]) i.setAttribute('inputmode', p[1]); else i.removeAttribute('inputmode');
        });
    }
    function cards() {
        if (!wired || !phone()) return;
        var rows = B().rows;
        if (!rows.some(function (r) { return r.id === active; })) active = rows.length ? (rows.find(function (r) { return r.symbol && !r.qty; }) || rows[rows.length - 1]).id : null;
        qa('#bomRows tr').forEach(function (tr) {
            var r = rowOf(tr); if (!r) return;
            sideOf(tr);
            numeric(tr, true);
            var s = q('.bom-sym-in', tr);
            if (s && r.symbol && document.activeElement !== s) s.value = label(r);
            if (s && !q('.bom-m-x', tr)) {
                var x = el('button', 'bom-m-only bom-m-x', '✕'); x.type = 'button'; x.setAttribute('aria-label', 'Change symbol');
                s.parentNode.insertBefore(x, s.nextSibling);
            }
            var del = q('.bom-del', tr);
            if (del && !q('.bom-m-copy', tr)) {
                var c = el('button', 'bom-m-only bom-m-copy', '⧉'); c.type = 'button'; c.setAttribute('aria-label', 'Copy this order');
                del.parentNode.insertBefore(c, del);
            }
            tr.classList.toggle('bom-m-lone', rows.length === 1);
            line(tr, r);
        });
        pad.reattach();
    }
    function line(tr, r) {
        var shut = r.id !== active, sum = q('.bom-m-sum', tr);
        tr.classList.toggle('bom-m-line', shut);
        if (!shut) { if (sum) sum.remove(); return; }
        if (!sum) { sum = el('td', 'bom-m-sum'); tr.insertBefore(sum, tr.firstChild); }
        var side = tr.getAttribute('data-m-side'), n = r.lot_size > 1 ? lotsWord(Math.abs(r.lots)) : (r.qty ? formatQuantity(Math.abs(r.qty)) : '');
        sum.innerHTML = '<b class="' + (side === 'SELL' ? 'bom-sell' : 'bom-buy') + '">' + esc((side || '') + ' ' + n) + '</b><span>' +
            esc(r.symbol ? label(r) : 'No symbol yet') + (r.symbol ? ' · ' + (r.price ? esc(formatPrice(r.price)) : 'market') + ' · ' + esc(who(r.trader_id)) : '') + '</span><i>▾</i>';
    }
    function setActive(id) {
        if (id === active) return;
        closeKeys(); active = id; cards();
        var tr = q('#bomRows tr[data-rid="' + id + '"]'); if (tr) tr.scrollIntoView({ block: 'nearest' });
    }
    function rowClick(e) {
        if (!phone()) return;
        var tr = e.target.closest('tr'); if (!tr) return;
        if (tr.classList.contains('bom-m-line')) { setActive(Number(tr.dataset.rid)); return; }
        if (e.target.closest('.bom-m-copy')) { addFrom(rowOf(tr)); return; }
        if (e.target.closest('.bom-m-x')) { var s = q('.bom-sym-in', tr); lastTap = Date.now(); s.value = ''; s.focus(); }
    }
    // A new order through the desktop's own "Add row", which copies the LAST row: put the wanted original (a copied
    // card, or an empty one) last for a moment, let the desktop add its row, then remove that helper with its own 🗑.
    function addFrom(from) {
        closeKeys();
        var S = B(), tmp = from ? Object.assign({}, from, { tags: from.tags.slice() })
            : { trader_id: S.acct ? S.acct.investor_id : null, symbol: '', display: '', security_id: null, security_type: 'EQUITY',
                asset_class: null, exchange: 'NSE', lot_size: 1, lots: 0, qty: 0, price: 0, tags: [] };
        tmp.id = S.seq++;
        S.rows.push(tmp);
        byId('bomAddRow').click();
        active = S.rows[S.rows.length - 1].id;
        q('#bomRows .bom-del[data-rid="' + tmp.id + '"]').click();
        setTimeout(function () { var tr = q('#bomRows tr[data-rid="' + active + '"]'); if (tr) tr.scrollIntoView({ block: 'nearest' }); }, 60);
    }

    // A text box is focused by the desktop code when the window opens; on a phone that would pop the keyboard up unasked.
    var lastTap = 0;
    function focusIn(e) {
        if (!phone()) return;
        var t = e.target;
        if (t.matches('.bom-sym-in, .bom-tr') && Date.now() - lastTap > 700) { t.blur(); return; }   // screen-geometry
        if (t.matches('.bom-lots, .bom-qty, .bom-px')) { if (!t.disabled) pad.open(t); return; }
        closeKeys();
        if (t.matches('.bom-sym-in')) { var r = rowOf(t.closest('tr')); if (r && r.symbol && t.value === label(r)) setTimeout(function () { try { t.select(); } catch (_) {} }, 0); }
    }
    // Leaving the symbol box without picking: show the symbol the order really holds, never a half-typed one.
    function focusOut(e) {
        var t = e.target;
        if (!phone() || !t.matches('.bom-sym-in')) return;
        setTimeout(function () {
            if (!t.isConnected || document.activeElement === t) return;
            var r = rowOf(t.closest('tr')); if (r) t.value = r.symbol ? label(r) : '';
        }, 260);
    }

    // =====================================================================
    // Goes to the broker · balance · charges
    // =====================================================================
    function orderNames() {       // "NSE:INDIANB27JANFUT" → the contract's name in the app's list
        if (!wired || !phone()) return;
        var p = B().lastPlan; if (!p) return;
        qa('#bomOrders .bom-ord').forEach(function (d, i) {
            var o = p.orders[i], t = d.childNodes[1];
            if (o && t && t.nodeType === 3) t.nodeValue = t.nodeValue.replace(o.display, label(o));
        });
        if (!pad.isOpen()) qa('#bomRows tr').forEach(function (tr) { var r = rowOf(tr); if (r) line(tr, r); });
    }
    function folds() {            // small phones: one line that opens; every figure is copied from the desktop's own box
        if (!wired || !phone()) return;
        var m = byId('bomMargin'), c = byId('bomCharges'), kv = qa('.bom-kv', m);
        var pick = function (re) { return kv.filter(function (k) { return re.test(k.firstChild.textContent); }).pop(); };
        var need = pick(/margin needed/i), chk = pick(/^\s*check/i), avail = pick(/total f&o margin available|margin available|total available/i);
        var f1 = q('.bom-m-fold', m.closest('.bom-box')), f2 = q('.bom-m-fold', c.closest('.bom-box'));
        f1.innerHTML = '<span>Margin needed <b>' + (need ? need.lastChild.innerHTML : '-') + '</b></span><span>' +
            (chk ? chk.lastChild.innerHTML : avail ? 'available <b>' + avail.lastChild.innerHTML + '</b>' : '') + '</span><i></i>';
        var tot = q('.bom-c3.tot', c);
        f2.innerHTML = '<span>Charges (est., ₹)</span><span>' + (tot ? 'Self <b>' + tot.children[1].innerHTML + '</b> · Traders <b>' + tot.children[2].innerHTML + '</b>' : '-') + '</span><i></i>';
    }
    function footMsg() {
        var n = byId('bomFootNote'), m = q('.bom-m-pwmsg'); if (!n || !m) return;
        if (fromRow && !/^(Market and limit|Rolls go)/.test(n.textContent)) {      // what the row click left out or cleared
            fromRow = false;
            if (!/^Filled in/.test(n.textContent)) notice(n.textContent, 'w');
        }
        m.textContent = n.textContent; m.classList.toggle('bad', n.classList.contains('bom-err'));
        m.style.display = n.classList.contains('bom-err') || /^(Sending|Rolling)/.test(n.textContent) ? '' : 'none';
    }

    // =====================================================================
    // Confirm sheet
    // =====================================================================
    function restoreButtons() { byId('bomSend').textContent = 'Send to broker'; byId('bomPwCancel').textContent = phone() ? 'Back' : 'Cancel'; }
    var ltpAt = {};
    function openConfirm() {
        if (!phone()) { restoreButtons(); return; }
        closeKeys(); footMsg();
        q('.bom-m-pwmsg').style.display = 'none';
        bioPaint(); bioCheck();
        ltpAt = {};
        paintConfirm();
        // Market orders: read the price now, and show when it was read. Never an older one.
        var mk = {}; ((B().lastPlan || {}).orders || []).forEach(function (o) { if (!o.price) mk[o.symbol] = 1; });
        var syms = Object.keys(mk); if (!syms.length) return;
        syms.forEach(function (s) { ltpAt[s] = 'reading the price…'; }); paintConfirm();
        Promise.resolve(window.fyersCall ? window.fyersCall({ action: 'quotes', symbols: syms }) : null).then(function (d) {
            var got = {}, t = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata' });
            ((d && d.d) || []).forEach(function (it) { if (it && it.v && it.v.lp > 0) got[it.n || it.v.symbol] = it.v.lp; });
            syms.forEach(function (s) {
                if (got[s]) { B().ltp[s] = got[s]; ltpAt[s] = 'LTP ' + formatPrice(got[s]) + ' at ' + t; } else ltpAt[s] = 'latest price not available';
            });
            paintConfirm();
        }).catch(function () { syms.forEach(function (s) { ltpAt[s] = 'latest price not available'; }); paintConfirm(); });
    }
    function paintConfirm() {
        var S = B(), p = S.lastPlan, box = q('.bom-m-confirm'); if (!p || !box) return;
        var n = p.orders.length, night = byId('bomOvernight').checked && S.tab !== 'roll';
        var list = p.orders.map(function (o) {
            var rows = o.roll ? [] : S.rows.filter(function (r) { return r.symbol === o.symbol && r.qty && (r.qty < 0 ? 'SELL' : 'BUY') === o.side && (r.price > 0 ? r.price : 0) === o.price; });
            var split = rows.length ? rows.map(function (r) {
                var v = byId('bomVal_' + r.id);
                return esc(who(r.trader_id)) + ' ' + (r.lot_size > 1 ? lotsWord(Math.abs(r.lots)) : formatQuantity(Math.abs(r.qty))) + (v && v.textContent ? ' <span class="v">· value ' + esc(v.textContent) + '</span>' : '');
            }) : o.lines.map(function (l) { return esc(who(l.trader_id)) + ' ' + lotsWord(l.lots); });
            var tag = o.roll ? '<em>' + (instrument(o.symbol) && o.symbol === (S.roll.list.find(function (x) { return x.bare === o.roll; }) || {}).symbol ? 'roll · exit' : 'roll · entry') + '</em>'
                : o.closingUnits ? '<em>' + (o.closingUnits >= o.units ? 'exit' : 'part exit') + '</em>' : '';
            return '<div class="bom-m-big"><div class="n"><b class="' + (o.side === 'SELL' ? 'bom-sell' : 'bom-buy') + '">' + o.side + ' ' +
                (o.lot_size > 1 ? lotsWord(o.lots) : formatQuantity(o.units)) + '</b> · ' + (o.price ? 'limit ' + esc(formatPrice(o.price)) : '<b class="mkt">MARKET</b>') + tag + '</div>' +
                '<div class="d"><b>' + esc(label(o)) + '</b>' + (o.lot_size > 1 ? ' · ' + formatQuantity(o.units) + ' qty' : '') + '</div>' +
                '<div class="s">' + split.join(rows.length ? '<br>' : ' · ') + (ltpAt[o.symbol] ? '<br>' + esc(ltpAt[o.symbol]) : '') + '</div></div>';
        }).join('');
        box.innerHTML = '<h2>Send ' + (n === 1 ? 'this' : 'these') + ' to ' + esc(brokerName()) + '?</h2><div class="ac">' + esc(acctName()) + ' · ' + n + (n === 1 ? ' order' : ' orders') +
            (night ? ' · <b class="night">Keep overnight</b>' : '') + '</div><div class="bom-m-list">' + list + '</div>';
        byId('bomSend').textContent = (n > 1 ? 'Send ' + n + ' orders' : 'Send to broker') + (bioOn() ? ' · ' + bioName() : '');
        byId('bomPwCancel').textContent = 'Back';
    }

    // =====================================================================
    // Touch ID / Face ID instead of typing the order password (release 3, owner 30-Dec-2026: plan Q14 (a)).
    // iPhone app only, and only a build that has the secure store (WMSKeychain); anywhere else nothing here shows.
    // The iPhone keeps the password and hands it over after the fingerprint or face; it then goes into the window's
    // own password box and the window's own Send runs, so the server sees exactly what it sees today.
    // Saved only after an order went through with it. Typing it always stays possible.
    // =====================================================================
    function bioPlugin() {
        try { var C = window.Capacitor; return C && C.isNativePlatform && C.isNativePlatform() && C.Plugins && C.Plugins.WMSKeychain || null; } catch (e) { return null; }
    }
    function bioWho() { return String((window.currentUser && window.currentUser.email) || '').toLowerCase(); }
    function bioName() { return BIO.kind === 'face' ? 'Face ID' : 'Touch ID'; }
    function bioReady() { return !!bioPlugin() && (BIO.kind === 'touch' || BIO.kind === 'face'); }
    function bioOn() { return phone() && bioReady() && BIO.saved && !BIO.typed; }
    function bioReset() { BIO.typed = false; BIO.used = false; BIO.hint = ''; BIO.keep = true; }
    function bioWire(pw) {
        var d = el('div', 'bom-m-only bom-m-bio'); pw.appendChild(d);
        d.addEventListener('click', function (e) {
            if (!e.target.closest('.bom-m-typeit') || BIO.busy) return;
            BIO.typed = true; bioPaint(); paintConfirm(); byId('bomPwInput').focus();
        });
        d.addEventListener('change', function (e) { if (e.target.type === 'checkbox') BIO.keep = e.target.checked; });
        pw.addEventListener('click', function (e) {          // before the window's own Send
            if (!e.target.closest('#bomSend') || !bioOn() || byId('bomPwInput').value) return;
            e.stopPropagation(); e.preventDefault();
            bioSend();
        }, true);
        bioCheck();
    }
    function bioPaint() {
        var pw = byId('bomPw'), d = q('.bom-m-bio'); if (!pw || !d) return;
        var on = bioOn();
        pw.classList.toggle('bom-m-byid', on);
        var h = BIO.hint ? '<p>' + esc(BIO.hint) + '</p>' : '';
        if (on) h = h + '<button type="button" class="bom-m-typeit">Type the password instead</button>';
        else if (phone() && bioReady() && !BIO.saved) h = h + '<label><input type="checkbox"' + (BIO.keep ? ' checked' : '') + '> Use ' + bioName() + ' next time</label>';
        if (d.innerHTML !== h) d.innerHTML = h;
        d.style.display = h ? '' : 'none';
    }
    function bioCheck() {
        var P = bioPlugin(); if (!P || !bioWho()) return;
        Promise.resolve(P.keyStatus({ account: bioWho() })).then(function (s) {
            if (BIO.busy || !s || (s.kind === BIO.kind && s.saved === BIO.saved)) return;
            BIO.kind = s.kind; BIO.saved = !!s.saved;
            if (byId('bomPw').classList.contains('show')) { bioPaint(); paintConfirm(); }
        }).catch(function (e) { console.warn('Touch ID / Face ID: not available', e && e.message); });
    }
    async function bioSend() {
        if (BIO.busy || busy) return;
        var P = bioPlugin(), pw = byId('bomPw'), box = byId('bomPwInput'), btn = byId('bomSend'), v = '';
        if (btn.disabled) return;
        BIO.busy = true; btn.disabled = true;
        try {
            var r = await P.keyRead({ account: bioWho(), reason: btn.textContent.split(' · ')[0] + ' to ' + brokerName() });
            v = (r && r.value) || '';
        } catch (e) {
            var c = e && e.code;
            if (c === 'gone') { Promise.resolve(P.keyClear({ account: bioWho() })).catch(function () {}); BIO.saved = false; BIO.typed = true; BIO.hint = 'The fingerprints or face on this phone changed. Type the password once more.'; }
            else if (c !== 'cancel') { BIO.typed = true; BIO.hint = bioName() + ' did not work. Type the password.'; }
        } finally { BIO.busy = false; btn.disabled = false; }
        if (!v) { bioPaint(); paintConfirm(); return; }
        if (!isOpen() || !pw.classList.contains('show')) return;       // the sheet was closed meanwhile: nothing is sent
        BIO.used = true;
        box.value = v; btn.click(); box.value = '';                    // the window's own Send reads it at once
    }
    // After the server's answer. Never changes the answer, and never holds it up.
    async function bioAfter(res, typed) {
        try {
            var P = bioPlugin();
            if (!P || !phone()) return res;
            if (res.status === 401) {
                var j = await res.clone().json();
                if (/wrong order password/.test(j.error || '') && BIO.used) {      // the order password was changed since
                    BIO.saved = false; BIO.used = false; BIO.typed = true; BIO.hint = 'The saved password is no longer right. Type the new one once.';
                    Promise.resolve(P.keyClear({ account: bioWho() })).catch(function () {});
                    bioPaint(); paintConfirm();
                }
            } else if (res.ok && !BIO.used && !BIO.saved && BIO.keep && bioReady()) {
                BIO.saved = true;
                Promise.resolve(P.keySave({ account: bioWho(), value: typed })).catch(function (e) { BIO.saved = false; console.warn('Touch ID / Face ID: not saved', e && e.message); });
            }
        } catch (e) { console.warn('Touch ID / Face ID:', e && e.message); }
        return res;
    }

    // =====================================================================
    // Today's orders — the desktop's own list, each order as a card
    // =====================================================================
    function todayCards() {
        if (!wired || !phone()) return;
        qa('#bomToday > .bom-ord').forEach(function (d) {
            if (d.classList.contains('bom-m-t')) return;
            var time = q('.bom-note', d), roll = q('.bom-badge', d), side = q('b', d), st = q('.bom-st', d), cx = q('.bom-cxl', d), split = q('.bom-split', d);
            if (!side || !st || !split) return;
            var err = q('.bom-err', d), fill = qa('.bom-note', d)[1];
            // the words between the side and the status: " NAME · limit 870.00 · overnight"
            var txt = '', n = side.nextSibling;
            while (n && n !== st) { txt = txt + n.textContent; n = n.nextSibling; }
            var cut = txt.indexOf(' · '), name = txt.slice(0, cut < 0 ? txt.length : cut).trim(), kind = cut < 0 ? '' : txt.slice(cut + 3).replace(/\u00a0/g, ' ').trim();
            var row = function (cls, a, b) { var r = el('div', 'bom-m-tl ' + cls); a.forEach(function (x) { if (x) r.appendChild(x); }); var s = el('span', 'sp'); r.appendChild(s); if (b) r.appendChild(b); return r; };
            var r1 = row('', [side, el('b', 'nm', esc(name))], st);
            var r2 = row('sm', [time, el('span', '', esc('· ' + kind)), roll], fill);
            var r3 = row('sm', [split], cx);
            d.textContent = ''; d.appendChild(r1); d.appendChild(r2); d.appendChild(r3);
            if (err) d.appendChild(err);
            d.classList.add('bom-m-t');
        });
    }

    // =====================================================================
    // Lost signal
    // =====================================================================
    var KEY = 'wms_live_order_sent_v1', busy = false, refMap = {};
    var realFetch = window.fetch.bind(window);
    function saved() { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch (e) { return null; } }
    function save(p) { if (p) localStorage.setItem(KEY, JSON.stringify(p)); else localStorage.removeItem(KEY); }
    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function older(p, ms) { return Date.now() - p.at > ms; }   // screen-geometry
    function answer(o, status) { return new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json' } }); }
    function timed(url, init, ms) {
        var c = new AbortController(), t = setTimeout(function () { c.abort(); }, ms);
        return realFetch(url, Object.assign({}, init, { signal: c.signal })).then(function (r) {
            return r.text().then(function (x) { clearTimeout(t); return { status: r.status, text: x }; });
        }).catch(function (e) { clearTimeout(t); throw e; });
    }
    // Is it in the order queue? → the rows, or [] (looked, not there). Throws when the queue could not be read.
    async function look(ref) {
        if (typeof wmsEnsureFreshAuth === 'function') await wmsEnsureFreshAuth();
        var r = await timed(window.SUPABASE_URL + '/rest/v1/wms_live_commands?select=id,payload,action&action=eq.place&signal_ref=like.' + encodeURIComponent(ref + '-*'), { headers: wmsHeaders() }, 8000);
        if (r.status !== 200) throw new Error('HTTP ' + r.status);
        var rows = JSON.parse(r.text);
        if (!Array.isArray(rows)) throw new Error('not readable');
        return rows;
    }
    function net(html) { var n = q('.bom-m-net'); if (!n) return; n.innerHTML = html ? '<div>' + html + '</div>' : ''; n.classList.toggle('show', !!html && phone()); }
    // Keep looking until it is found, or it is clearly not there. A roll may still be cancelling resting orders for
    // up to ~30 s before it queues its two orders, so it is looked for longer.
    async function search(p) {
        var need = p.roll ? 12 : 5, seen = 0, misses = 0;
        while (seen < need && misses < 30) {
            net('<h2>Checking whether it was sent…</h2><p>The signal dropped before the answer came back.</p><p class="w"><b>Do not send it again yet.</b> WMS is looking for this order in the queue. It can never be placed twice.</p><span>' +
                (misses && !seen ? 'No signal — waiting…' : 'Checking… try ' + (seen + 1) + ' of ' + need) + '</span>');
            try { var rows = await look(p.ref); if (rows.length) return rows; seen++; } catch (e) { misses++; }
            if (seen < need) await sleep(p.roll ? 4000 : 2500);
        }
        return seen >= need ? [] : null;
    }
    function done(p, rows, body) {     // the answer the window would have received
        save(null);
        var out = { ok: true, recovered: true, client_ref: p.ref, orders: rows };
        if (p.roll) {
            var nx = window.bomRowActions && bomRowActions.nextContract(body.position.symbol);
            out.from = body.position.symbol; out.to = nx ? nx.symbol : ''; out.cancelled = 0; out.lots = rows[0].payload && rows[0].payload.lots;
        }
        return answer(out);
    }
    async function guarded(url, init, body) {
        var roll = body.action === 'roll', mine = JSON.stringify([body.account, body.rows || body.position, !!body.overnight]);
        busy = true;
        try {
            var p = saved();
            if (p && p.unsure) {       // an earlier order never got a clear answer: settle that one first
                var was = null;
                try { was = await look(p.ref); } catch (e) { was = await search(p); }
                net('');
                if (was === null) throw new Error('no signal. WMS could not check your last order yet. Nothing new was sent');
                if (was.length) {
                    if (p.mine === mine) { refMap[body.client_ref] = p.ref; return done(p, was, body); }
                    save(null);
                    throw new Error('your earlier order did go through. See Today\'s orders, then send this one if you still want it');
                }
                if (older(p, 600000)) p = null;       // ten minutes on, it can no longer arrive
            } else p = null;
            var ref = p ? p.ref : body.client_ref, before = !!p;
            refMap[body.client_ref] = ref;
            p = { ref: ref, roll: roll, mine: mine, at: Date.now(), unsure: true };
            save(p);                                   // BEFORE sending. If the phone cannot save it, nothing is sent.
            if (!saved()) throw new Error('this phone could not save the order\'s reference. Nothing was sent');
            if (typeof wmsEnsureFreshAuth === 'function') await wmsEnsureFreshAuth();
            var send = Object.assign({}, init, { headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(Object.assign({}, body, { client_ref: ref })) });
            var r = null, j = null;
            try { r = await timed(url, send, roll ? 90000 : 40000); j = JSON.parse(r.text); } catch (e) { j = null; }
            if (j && j.ok === true) { save(null); return answer(j, r.status); }
            var clear = j && j.ok === false && r.status !== 409 && r.status < 500;
            if (clear || (j && j.ok === false && r.status === 409 && !/already sent/.test(j.error || ''))) {
                if (!before) save(null);               // refused, and nothing earlier is in doubt
                if (r.status === 401 && !/password/.test(j.error || '')) j.error = 'please sign in again — ' + j.error;
                return answer(j, r.status);
            }
            // No answer, a broken one, a server fault, or "already sent": ask the queue.
            var rows = await search(p);
            net('');
            if (rows && rows.length) {
                if (before && p.mine !== mine) { save(null); throw new Error('one of your last two orders went through, never both. See Today\'s orders'); }
                return done(p, rows, body);
            }
            if (rows === null) throw new Error('no signal. WMS could not check whether it was sent. Try again when you have signal; it cannot be placed twice');
            throw new Error((j && j.error ? j.error + '. ' : 'the signal dropped. ') + 'WMS looked: it was not sent. You can send it again; it cannot be placed twice');
        } finally { busy = false; net(''); }
    }
    window.fetch = function (input, init) {
        try {
            var url = typeof input === 'string' ? input : (input && input.url) || '';
            if (url.indexOf('/functions/v1/wms-broker-order') >= 0 && init && typeof init.body === 'string') {
                var body = JSON.parse(init.body);
                if (body.action === 'place' || body.action === 'roll') return guarded(url, init, body).then(function (res) { return bioAfter(res, body.password); });
            } else if (url.indexOf('signal_ref=like.BOM-') >= 0) {      // the desktop's booking watch follows the reference really used
                for (var k in refMap) if (refMap[k] !== k && url.indexOf(k) >= 0) return realFetch(url.replace(k, refMap[k]), init);
            }
        } catch (e) { return Promise.reject(e); }
        return realFetch(input, init);
    };
    function notice(t, cls) { var n = q('.bom-m-notice'); if (!n) return; n.className = 'bom-m-only bom-m-notice show ' + cls; n.textContent = t; }
    // The app was closed in the middle of a send: say what became of it when the window opens again.
    async function checkSaved() {
        var p = saved(), n = q('.bom-m-notice'); if (!n) return;
        n.textContent = ''; n.className = 'bom-m-only bom-m-notice';
        if (!p || !p.unsure || busy) return;
        var say = notice;
        say('Checking your last order…', 'w');
        var rows = null; try { rows = await look(p.ref); } catch (e) { /* no signal */ }
        if (busy) return;
        n.className = 'bom-m-only bom-m-notice';
        if (rows === null) say('No signal: your last order could not be checked. WMS checks it before anything new is sent.', 'w');
        else if (rows.length) { save(null); say('Your last order did reach the queue. See Today\'s orders.', 'ok'); }
        else if (older(p, 120000)) { save(null); say('Your last order was not sent. Nothing was placed.', 'bad'); }
        else say('Your last order is not in the queue so far. If you send it again, it cannot be placed twice.', 'w');
    }

    // =====================================================================
    // BUY / SELL / ROLL on an opened row (release 2). WHICH buttons show, why one is off, and what a tap fills in are
    // the desktop's own rules (trFnoDescribeRow, trPfDescribeRow, trWlDescribeRow); a tap only fills in the order.
    // =====================================================================
    var fromRow = false, wlOpen = null;
    function describe(fn, key, real) {
        if (typeof fn !== 'function') return null;
        var row = real;
        if (!row) { row = document.createElement('tr'); row.setAttribute('data-ra-key', key); row.appendChild(document.createElement('td')); }
        try { return fn(row); } catch (e) { console.warn('row buttons:', e); return null; }
    }
    function buttons(fn, key, real) {
        var d = describe(fn, key, real); if (!d) return null;
        var box = el('div', 'wms-ra');
        [['b', 'BUY'], ['s', 'SELL'], ['r', 'ROLL']].forEach(function (k) {
            var a = d[k[0]]; if (!a) return;
            var b = el('button', k[0] + (a.ok ? '' : ' off'), k[1]); b.type = 'button';
            b.addEventListener('click', function (e) {
                e.stopPropagation();
                // worked out again at the tap: the position or the login may have changed since the row was drawn
                var now = describe(fn, key, real), x = now && now[k[0]];
                if (!x || !x.ok) { if (typeof showAlert === 'function') showAlert(k[1] + ': ' + ((x && x.why) || 'not available now'), 'info', 3500); return; }
                lastTap = 0; fromRow = true; setTimeout(function () { fromRow = false; }, 10000);
                x.run();
                wire(); checkSaved();
            });
            box.appendChild(b);
        });
        box.addEventListener('click', function (e) { e.stopPropagation(); });
        return box;
    }
    function rowButtons() {
        if (!phone() || !allowed() || !window.bomRowActions || !(window.wmsRefData && wmsRefData.securitiesNfoReady)) return;
        // F&O: under an opened contract; and for the whole symbol at the foot of its card when it holds several contracts
        qa('#tr-fno-cards > .trm-row.trm-open[data-fno-ckey] + .trm-detail').forEach(function (d) {
            if (d.dataset.ra) return; d.dataset.ra = '1';
            var b = buttons(window.trFnoDescribeRow, 'grp|' + d.previousElementSibling.dataset.fnoCkey); if (b) d.appendChild(b);
        });
        qa('#tr-fno-cards > .trm-grp').forEach(function (g) {
            if (g.dataset.ra) return; g.dataset.ra = '1';
            var last = g, n = 0, x = g.nextElementSibling;
            while (x && !x.classList.contains('trm-grp')) { if (x.classList.contains('trm-sub')) n++; last = x; x = x.nextElementSibling; }
            if (n < 2) return;
            var b = buttons(window.trFnoDescribeRow, 'sym|' + g.dataset.fnoSymbol); if (!b) return;
            var foot = el('div', 'wms-ra-foot', '<span>All of ' + esc(g.dataset.fnoSymbol) + '</span>'); foot.appendChild(b);
            last.parentNode.insertBefore(foot, last.nextSibling);
        });
        // Portfolio: an opened holding, or an opened investor under "By investor"
        qa('#tr-portfolio-cards > .trm-row.trm-open[data-key] + .trm-detail').forEach(function (d) {
            if (d.dataset.ra) return; d.dataset.ra = '1';
            var k = d.previousElementSibling.dataset.key;
            var b = buttons(window.trPfDescribeRow, k.indexOf('inv:') === 0 ? 'i|' + trMobileBreakupKey + '|' + k.slice(4) : 'h|' + k); if (b) d.appendChild(b);
        });
        // Watchlist: tap a row to open its buttons (one row at a time)
        if (wlOpen) {
            var w = q('#trWlGrid .wl-security-row[data-item-id="' + wlOpen + '"]');
            if (w && !q('.wms-ra', w)) { var wb = buttons(window.trWlDescribeRow, wlOpen, w); if (wb) w.appendChild(wb); }
        }
    }
    document.addEventListener('click', function (e) {
        var w = e.target.closest && e.target.closest('#trWlGrid .wl-security-row');
        if (!w || !phone() || !allowed() || e.target.closest('button, input, .wl-alert-dot, .wl-alert-popover, .wms-ra')) return;
        var id = w.dataset.itemId, was = wlOpen;
        qa('#trWlGrid .wms-ra').forEach(function (n) { n.remove(); });
        wlOpen = was === id ? null : id;
        rowButtons();
        if (wlOpen && !q('.wms-ra', w)) wlOpen = null;
    });
    // The lists are redrawn on every price refresh: put the buttons back in the same moment, before the screen paints.
    (function watch() {
        var c = byId('content-container');
        if (!c) { setTimeout(watch, 250); return; }
        new MutationObserver(rowButtons).observe(c, { childList: true, subtree: true });
        rowButtons();
    })();
    window.addEventListener('wms-mode-change', function () { if (!phone()) qa('#trWlGrid .wms-ra').forEach(function (n) { n.remove(); }); rowButtons(); });
})();
