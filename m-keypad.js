// ============================================================================
// m-keypad.js — PHONE LAYER: the WMS calculator keypad (Phone Broker Order Plan v2, rows 2.1.1 and 3.2)
// ----------------------------------------------------------------------------
// Loaded ONLY on phones (app.html WMS_PHONE gate). One keypad for every phone form that asks for it: Live order
// (m-order.js) and New Entry (m-newentry.js). It types into the desktop's own number box and fires that box's own
// 'input' event, so the desktop does its usual work; sums use the app's own calculator (wmsEvalFormula).
//   wmsPhoneKeypad(opts) → { open(input), close(), isOpen(), reattach() }
//     opts.host      element the keypad sits in (its bottom edge)
//     opts.boxes     [{ sel:'.class', label:'Price', sign:true|false, next:'.class' }]
//     opts.side      optional: function (input) → element to tap to flip BUY / SELL when the row's side is fixed
//     opts.scroller  class added to the host while the keypad is up: 'wms-kp-on'
// Minus = sell, as everywhere in WMS. A half-typed sum ("870+") counts as 870; one that cannot be worked out (÷ 0)
// leaves the box as it was — never 0, which would mean "market" on an order.
// ============================================================================
(function () {
    'use strict';
    var KEYS = [['7'], ['8'], ['9'], ['÷', 'op', '/'], ['⌫', 'op', 'del'], ['4'], ['5'], ['6'], ['×', 'op', '*'], ['+/−', 'op', 'sign'],
        ['1'], ['2'], ['3'], ['−', 'op', '-'], ['Next ›', 'mk', 'next'], ['.'], ['0'], ['Clear', 'mk', 'clear'], ['+', 'op', '+'], ['Done', 'dn', 'done']];
    var pads = [];

    function shown(s) { return s.replace(/\*/g, ' × ').replace(/\//g, ' ÷ ').replace(/(\d)([+\-])/g, '$1 $2 ').replace(/-/g, '−'); }

    window.wmsPhoneKeypad = function (opts) {
        var kp = { el: null, rid: null, box: null, expr: '', fresh: true, bad: false };
        var pad = document.createElement('div');
        pad.className = 'wms-kp';
        pad.innerHTML = '<div class="wms-kp-ex"><span></span><span></span><b></b></div><div class="wms-kp-grid">' +
            KEYS.map(function (k) { return '<button type="button" class="' + (k[1] || '') + '" data-k="' + (k[2] || k[0]) + '">' + k[0] + '</button>'; }).join('') + '</div>';
        pad.addEventListener('mousedown', function (e) { e.preventDefault(); });      // the box keeps its focus
        pad.addEventListener('click', function (e) { var b = e.target.closest('button'); if (b) press(b.dataset.k); });
        opts.host.appendChild(pad);

        function boxOf(input) { return opts.boxes.find(function (b) { return input.matches(b.sel); }); }
        function fixedSide() { return opts.side && kp.el ? opts.side(kp.el) : null; }
        function open(input) {
            if (kp.el === input) return;
            if (kp.el) kp.el.classList.remove('wms-kp-fx');
            kp.el = input; kp.rid = input.dataset.rid; kp.box = boxOf(input);
            var v = input.value.replace(/,/g, '');
            if (fixedSide()) v = v.replace('-', '');
            kp.expr = /^-?[\d.]+$/.test(v) ? v : ''; kp.fresh = true; kp.bad = false;
            opts.host.classList.add('wms-kp-on');
            pad.querySelector('[data-k="sign"]').disabled = !kp.box.sign;
            input.classList.add('wms-kp-fx');
            show();
            setTimeout(function () { if (kp.el) (kp.el.closest('td') || kp.el).scrollIntoView({ block: 'center' }); }, 30);
        }
        function close() {
            if (!kp.el && !kp.rid) return;
            var i = kp.el; kp.el = null; kp.rid = null;
            opts.host.classList.remove('wms-kp-on');
            if (i) { i.classList.remove('wms-kp-fx'); i.blur(); }
        }
        function reattach() {      // the desktop redrew the rows while the keypad was open
            if (!kp.rid || (kp.el && kp.el.isConnected)) return;
            var i = opts.host.querySelector(kp.box.sel + '[data-rid="' + kp.rid + '"]');
            if (!i || i.disabled) { close(); return; }
            kp.el = i; i.classList.add('wms-kp-fx');
        }
        function show() {
            var ex = pad.firstChild, sum = /[\d.][+\-*/]/.test(kp.expr), r = value();
            ex.children[0].textContent = kp.box.label;
            ex.children[1].textContent = sum ? shown(kp.expr) : '';
            ex.children[2].textContent = kp.bad ? 'not a number' : sum ? (r == null ? '…' : r.replace('-', '−')) : shown(kp.expr) || '0';
        }
        // The sum's result, written the way the app's "=" calculator writes it (whole, else 2 decimals).
        function value() {
            var x = kp.expr.replace(/[+\-*\/.]+$/, '');          // "870+" counts as 870 until the next digit
            if (!x) return '';
            if (/^-?[\d.]+$/.test(x)) return x;                  // a plain number stays exactly as typed
            var r = wmsEvalFormula(x);
            return r.ok ? String(Number(r.value.toFixed(2))) : null;
        }
        function press(k) {
            if (!kp.el) return;
            if (!kp.el.isConnected) { reattach(); if (!kp.el) return; }
            var isOp = '+-*/'.indexOf(k) >= 0;
            if (k === 'done') { if (finish()) close(); return; }
            if (k === 'next') { if (finish()) next(); return; }
            if (k === 'clear') { kp.expr = ''; }
            else if (k === 'del') { kp.expr = kp.expr.slice(0, -1); }
            else if (k === 'sign') {
                var flip = fixedSide(); if (flip) { flip.click(); reattach(); return; }      // the row's own BUY / SELL switch
                var now = value(); if (now === null) return;
                kp.expr = kp.expr === '-' ? '' : now === '' ? '-' : now.charAt(0) === '-' ? now.slice(1) : '-' + now;
            }
            else if (isOp) {
                if (!kp.expr || kp.expr === '-') { if (k !== '-' || !kp.box.sign) return; kp.expr = '-'; }
                else kp.expr = kp.expr.replace(/[+\-*/]$/, '') + k;
            }
            else {
                if (kp.fresh) kp.expr = '';
                if (k === '.' && /\.\d*$/.test(kp.expr)) return;
                kp.expr = kp.expr + k;
            }
            kp.fresh = false; kp.bad = false;
            var v = value();
            if (v && fixedSide()) v = v.replace('-', '');
            if (v === null) kp.bad = true;
            else { kp.el.value = v; kp.el.dispatchEvent(new Event('input', { bubbles: true })); }
            show();
        }
        function finish() { if (value() === null) { kp.bad = true; show(); return false; } return true; }
        function next() {
            var tr = kp.el.closest('tr'), n = kp.box.next && tr && tr.querySelector(kp.box.next);
            if (n && !n.disabled) n.focus(); else close();
        }
        // A tap anywhere else, or the form going away, closes it.
        document.addEventListener('pointerdown', function (e) {
            if (!kp.el || pad.contains(e.target)) return;
            var b = e.target.closest && e.target.closest('input'); if (b && opts.host.contains(b) && boxOf(b)) return;
            close();
        }, true);
        document.addEventListener('click', function () { setTimeout(function () { if (kp.el && kp.el.isConnected && !kp.el.getClientRects().length) close(); }, 0); }, true);

        var api = { open: open, close: close, reattach: reattach, isOpen: function () { return !!kp.el; } };
        pads.push(api);
        return api;
    };
    // Back closes an open keypad first (m-nav.js).
    window.wmsPhoneKeypadBack = function () { var p = pads.find(function (x) { return x.isOpen(); }); if (!p) return false; p.close(); return true; };
})();
