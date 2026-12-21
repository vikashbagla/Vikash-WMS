// =============================================================================
// broker-order-modal.js — the Broker Order modal (app-wide, desktop).
//
// Places orders straight with the broker on the CHOSEN investor › broker account
// (Broker Order Modal Plan v6, phase 3). Opened from the ribbon's broker-order icon,
// next to the Add Transaction icon (both share the old Trade button's space).
//
//   New order tab   account cards (login status, never a token) → rows (Trader ·
//                   Symbol · Lots · Qty · Price · Value · Tags, like Add Trade) → a live
//                   panel that recalculates as you type: the broker orders after
//                   grouping (with each trader's split), the broker balance and the
//                   estimated margin, the estimated charges → Place → order password
//                   (Enter sends, Esc / Cancel goes back with every row kept).
//   Today's orders  the modal's orders today: broker status, fills, each trader's line
//                   (rollover legs carry a "roll" badge).
//   Rollover        the account's open futures (one row per contract, traders inside, split
//                   by the engine that opened them), the Fyers match dot, both LTPs → tick →
//                   Roll → password → the server's roll action (Rollover Tab Plan v2, 12-Nov).
//
// The server (wms-broker-order) checks everything again and does the placing and the
// booking. This file does NO writes of its own except through that server function.
// Numbers use the app's shared formatters and charge engine; the "=" calculator works
// in every number box (app-wide). Phone: not shown yet (phase 6).
//
// Created 07-Nov-2026.
// =============================================================================

(function () {
  'use strict';
  // GTT (test) tab — dev site only (owner, 26-Nov-2026).
  var GTT_TEST = /(^|\.)vikash-wms\.pages\.dev$/.test(location.hostname);

  var BOM = {
    accounts: [],            // login-status rows (Fyers + MOSL) with investor + broker ids
    acct: null,              // the chosen account row
    traders: [],             // investors with an account at the chosen broker
    rows: [],                // modal rows
    seq: 1,
    funds: null,             // { at, available, lines[] } | { error }
    fundsBusy: false,
    fundsRefreshing: false,  // showing the last reading while a fresh one loads (11-Nov)
    fundsCache: {},          // investor|broker → last good reading (this page session)
    tab: 'new',
    pollTimer: null,
    tagCtrls: {},
    ddCtrls: {},
    ddItems: {},
    ltp: {},                 // symbol → last price (for market rows)
  };
  window.BOM_STATE = BOM;   // for testing / inspection only

  var esc = function (t) { return String(t == null ? '' : t).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var num = function (v) { var n = parseFloat(String(v == null ? '' : v).replace(/,/g, '')); return isFinite(n) ? n : 0; };
  var rupees = function (v) { return (v == null || isNaN(v) || v === 0) ? '-' : '₹' + Math.abs(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); };
  var price2 = function (v) { return typeof formatPrice === 'function' ? formatPrice(v) : String(v); };
  var amt = function (v) { return typeof formatAmount === 'function' ? formatAmount(v) : String(v); };
  var qtyFmt = function (v) { return typeof formatQuantity === 'function' ? formatQuantity(v) : String(v); };
  var unitDesc = function () { return typeof getUnitDescription === 'function' ? getUnitDescription() : '₹'; };
  var invName = function (id) { var i = (wmsRefData.investorObjMap || {})[id]; return i ? (i.short_name || i.name) : '?'; };
  var brkCode = function (id) { var b = (wmsRefData.brokerObjMap || {})[id]; return b ? (b.broker_code || b.name || '') : ''; };
  var fmtQ = function (q) { return q ? (q < 0 ? '-' : '') + qtyFmt(Math.abs(q)) : ''; };
  var isOption = function (sym) { return /(CE|PE)$/.test(String(sym || '')); };

  // ---------------------------------------------------------------------------
  // Styles (scoped to .bom-*)
  // ---------------------------------------------------------------------------
  function injectStyles() {
    if (document.getElementById('bom-styles')) return;
    var s = document.createElement('style');
    s.id = 'bom-styles';
    s.textContent = [
      '.bom-ov{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:3000;display:none;align-items:flex-start;justify-content:center;padding:4vh 16px;overflow:auto}',
      '.bom-ov.show{display:flex}',
      '.bom-m{background:#fff;border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.25);width:min(1080px,100%);min-width:740px;font-size:13px;color:#1a202c;display:flex;flex-direction:column}',
      '.bom-h{display:flex;align-items:center;justify-content:space-between;padding:12px 18px;border-bottom:1px solid #e2e8f0}',
      '.bom-h h3{margin:0;font-size:16px;display:flex;gap:10px;align-items:center}',
      '.bom-live{font-size:10.5px;font-weight:700;letter-spacing:.08em;color:#b91c1c;background:#fee2e2;border:1px solid #fecaca;padding:2px 8px;border-radius:999px}',
      '.bom-x{background:none;border:0;font-size:20px;color:#718096;cursor:pointer}',
      // Today's orders status beside × (owner, 13-Nov): green = nothing pending (safe to close); amber = still working.
      '.bom-hr{display:flex;align-items:center;gap:10px}',
      '.bom-done{display:none;font-size:12px;font-weight:600;padding:3px 10px;border-radius:999px;border:1px solid}',
      '.bom-done.ok{display:inline-block;color:#047857;background:#d1fae5;border-color:#a7f3d0}',
      '.bom-done.wip{display:inline-block;color:#92400e;background:#fef3c7;border-color:#fde68a}',
      '.bom-tabs{display:flex;gap:4px;padding:8px 18px 0}',
      '.bom-tab{border:1px solid #e2e8f0;border-bottom:0;background:#f7fafc;padding:6px 14px;border-radius:8px 8px 0 0;cursor:pointer;font:inherit;color:#4a5568}',
      '.bom-tab.on{background:#fff;color:#1a202c;font-weight:600}',
      '.bom-b{padding:12px 18px;border-top:1px solid #e2e8f0}',
      '.bom-lbl{font-size:10.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#718096;margin:2px 0 6px}',
      '.bom-lbl-row{display:flex;justify-content:space-between;align-items:baseline;gap:8px}',
      '.bom-at{text-transform:none;letter-spacing:0;font-weight:400;color:#a0aec0;font-size:10.5px;white-space:nowrap}',
      '.bom-rf{text-decoration:none;color:#2c7a7b;font-size:12px;margin-left:4px}',
      '.bom-kv.sub span:first-child{padding-left:10px;color:#4a5568}',
      '.bom-c3{display:grid;grid-template-columns:1fr 84px 84px;column-gap:16px;padding:2px 0;font-size:12.5px}',
      '.bom-c3 span:nth-child(n+2){text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.bom-c3.hd{margin:2px 0 4px}',
      '.bom-c3.hd span{font-size:10.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:#718096}',
      '.bom-c3.tot{border-top:1px solid #e2e8f0;margin-top:4px;padding-top:5px;font-weight:700}',
      '.bom-c3.sp{margin-top:6px}',
      '.bom-c3.sub span:first-child{padding-left:10px;color:#4a5568}',
      '.bom-accs{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:12px}',
      '.bom-acc{min-width:170px;padding:7px 12px;border-radius:8px;border:1.5px solid #cbd5e0;background:#fff;cursor:pointer;text-align:left;font:inherit}',
      '.bom-acc b{display:block;font-size:13.5px}',
      '.bom-acc i{font-style:normal;font-size:11.5px;color:#4a5568}',
      '.bom-acc.on{border-color:#2c7a7b;background:#e6f4f4;box-shadow:0 0 0 1px #2c7a7b inset}',
      '.bom-acc.off{opacity:.6;border-style:dashed;cursor:not-allowed}',
      '.bom-t{width:100%;border-collapse:collapse;min-width:0}',
      '.bom-t th{font-size:10px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:#718096;text-align:left;padding:4px;border-bottom:1px solid #e2e8f0}',
      '.bom-t td{padding:4px;border-bottom:1px solid #edf2f7;vertical-align:top}',
      '.bom-t input,.bom-t select{width:100%;box-sizing:border-box;padding:5px 7px;border:1px solid #cbd5e0;border-radius:6px;font:inherit;background:#fff}',
      '.bom-t input.r{text-align:right;font-variant-numeric:tabular-nums}',
      '.bom-t input:disabled{background:#f7fafc;color:#a0aec0}',
      '.bom-sub{font-size:10.5px;color:#718096;margin-top:2px;white-space:nowrap}',
      '.bom-val{box-sizing:border-box;padding:5px 7px;border:1px solid #e2e8f0;border-radius:6px;background:#f7fafc;color:#2d3748;text-align:right;font-variant-numeric:tabular-nums;min-height:30px;white-space:nowrap}',
      '.bom-sym{position:relative}',
      '.bom-sym .wms-dd{min-width:380px;font-size:12px}',
      '.bom-sym .wms-dd .sub{font-size:10px;color:#a0aec0;margin-left:6px}',
      '.bom-sym .wms-dd .wms-dd-item.nfo{color:#667eea}',
      '.bom-buy{color:#047857;font-weight:700}.bom-sell{color:#b91c1c;font-weight:700}',   /* buy green / sell red (owner, 12-Nov) */
      '.bom-side{display:inline-block;font-size:9.5px;font-weight:700;letter-spacing:.04em;border-radius:4px;padding:0 5px;cursor:pointer;color:#fff}',
      '.bom-side.b{background:#059669}.bom-side.s{background:#dc2626}',
      '.bom-del{background:none;border:0;cursor:pointer;color:#a0aec0;font-size:15px}',
      '.bom-add{margin:8px 0 2px;background:none;border:0;color:#2c7a7b;font-weight:600;cursor:pointer;font:inherit;padding:0}',
      '.bom-panel{display:grid;grid-template-columns:1fr 1fr 1fr;gap:12px;padding:12px 18px;border-top:1px solid #e2e8f0;background:#f7fafc}',
      '.bom-box{background:#fff;border:1px solid #e2e8f0;border-radius:9px;padding:9px 11px;min-width:0}',
      '.bom-kv{display:flex;justify-content:space-between;gap:8px;padding:2px 0;font-size:12.5px}',
      '.bom-kv span:last-child{font-variant-numeric:tabular-nums;text-align:right}',
      '.bom-kv.tot{border-top:1px solid #e2e8f0;margin-top:4px;padding-top:5px;font-weight:700}',
      '.bom-ord{border-bottom:1px dashed #e2e8f0;padding:4px 0}',
      '.bom-ord:last-child{border-bottom:0}',
      '.bom-ord b{font-variant-numeric:tabular-nums}',
      '.bom-split{font-size:11.5px;color:#4a5568;padding-left:10px}',
      '.bom-warn{color:#b45309;font-weight:600}',
      '.bom-ok{color:#047857;font-weight:600}',
      '.bom-err{color:#b91c1c}',
      '.bom-f{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:10px 18px;border-top:1px solid #e2e8f0}',
      '.bom-ov{display:flex;align-items:center;gap:6px;font-size:12.5px;white-space:nowrap;cursor:pointer;margin-left:auto}',
      '.bom-note{font-size:11.5px;color:#718096}',
      '.bom-btn{font:inherit;font-weight:600;border-radius:7px;padding:8px 16px;border:1px solid #cbd5e0;background:#fff;cursor:pointer}',
      '.bom-btn.go{background:#b91c1c;border-color:#b91c1c;color:#fff}',
      '.bom-btn:disabled{opacity:.5;cursor:not-allowed}',
      '.bom-pw{display:none;gap:10px;align-items:center;padding:10px 18px;border-top:1px solid #fecaca;background:#fef2f2;color:#991b1b;font-size:12.5px}',
      '.bom-pw.show{display:flex}',
      '.bom-pw input{width:200px;padding:6px 8px;border:1px solid #fca5a5;border-radius:6px;font:inherit}',
      '.bom-today .bom-ord{padding:8px 0}',
      '.bom-st{display:inline-block;font-size:11px;font-weight:600;padding:1px 8px;border-radius:999px;border:1px solid #cbd5e0;color:#4a5568}',
      '.bom-st.done{color:#047857;border-color:#6ee7b7;background:#ecfdf5}',
      '.bom-st.bad{color:#b91c1c;border-color:#fecaca;background:#fef2f2}',
      '.bom-st.wip{color:#1d4ed8;border-color:#bfdbfe;background:#eff6ff}',
      '.bom-rwrap{height:314px;overflow:auto;border:1px solid #e2e8f0;border-radius:8px}',   /* fixed: 5 rows, the rest scroll (owner, 12-Nov) */
      '.bom-rt tbody tr:not(.bom-rpr)>td{height:58px;box-sizing:border-box}',   /* every row fits 2 trader lines; grows only if more */
      '.bom-rt thead th{position:sticky;top:0;background:#fff;z-index:1}',
      '.bom-rt td{vertical-align:top}',
      '.bom-rt td.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.bom-rt td.bom-rcol,.bom-rt th.bom-rcol{padding-right:22px}',
      '.bom-rt td.bom-ncol,.bom-rt th.bom-ncol{padding-left:14px;border-left:1px solid #edf2f7}',
      '.bom-rt tr.soon td{background:#fffbeb}',
      '.bom-rt tr.bom-rpr td{border-bottom:1px solid #e2e8f0;padding-top:0;font-size:12px}',
      '.bom-rt input[type=checkbox]{width:18px;height:18px;margin:0 4px 0 0;vertical-align:middle}',
      '.bom-rtr{display:block;padding:2px 0;white-space:nowrap;cursor:pointer}',
      '.bom-rtr.off{color:#a0aec0;cursor:not-allowed}',
      '.bom-long{color:#047857;font-weight:600}',
      '.bom-short{color:#b91c1c;font-weight:600}',
      '.bom-badge{font-size:10px;font-weight:700;letter-spacing:.04em;color:#4338ca;background:#eef2ff;border:1px solid #c7d2fe;border-radius:999px;padding:0 6px}',
      '.bom-tg{font-size:10.5px;color:#718096}',
      '.bom-dot{font-size:13px;color:#a0aec0}',
      '.bom-dot.ok{color:#059669}',
      '.bom-dot.bad{color:#dc2626}',
      '#trBrokerOrderBtn img{height:16px;width:16px;vertical-align:middle;object-fit:contain}',
      // Broker-order button: its own colour, so it is never mistaken for ✎ Record a trade (brand purple).
      '.trading-header-bar #trBrokerOrderBtn{background:#0f766e}',
      '.trading-header-bar #trBrokerOrderBtn:hover{background:#115e59}',
    ].join('\n');
    document.head.appendChild(s);
  }

  // ---------------------------------------------------------------------------
  // Shell
  // ---------------------------------------------------------------------------
  function ensureShell() {
    if (document.getElementById('bomOverlay')) return;
    injectStyles();
    var ov = document.createElement('div');
    ov.className = 'bom-ov';
    ov.id = 'bomOverlay';
    ov.innerHTML =
      '<div class="bom-m" role="dialog" aria-label="Broker order">' +
        '<div class="bom-h"><h3>Broker order <span class="bom-live">LIVE</span></h3>' +
          '<div class="bom-hr"><span class="bom-done" id="bomDone"></span><button class="bom-x" id="bomClose" title="Close (Esc)">×</button></div></div>' +
        '<div class="bom-tabs"><button class="bom-tab on" data-tab="new">New order</button><button class="bom-tab" data-tab="today">Today\'s orders</button><button class="bom-tab" data-tab="roll">Rollover</button>' + (GTT_TEST ? '<button class="bom-tab" data-tab="gtt" title="Dev site only — test of Fyers GTT through the API">GTT (test)</button><button class="bom-tab" data-tab="mosl" title="Dev site only — MOSL API test campaign (Veins › MOSL, GOLDPETAL)">MOSL (test)</button>' : '') + '</div>' +
        '<div id="bomNew" style="display:flex;flex-direction:column;min-height:0;flex:1">' +
          '<div class="bom-b" style="flex:1">' +
            '<div class="bom-lbl">Account</div><div class="bom-accs" id="bomAccs"></div>' +
            '<div id="bomNewBody"><table class="bom-t"><thead><tr>' +
              '<th style="width:110px">Trader</th><th>Symbol</th><th style="width:70px">Lots</th><th style="width:90px">Qty</th>' +
              '<th style="width:110px">Price <span style="text-transform:none;letter-spacing:0">(0 = market)</span></th><th style="width:120px">Value</th><th style="width:170px">Tags</th><th style="width:24px"></th>' +
            '</tr></thead><tbody id="bomRows"></tbody></table>' +
            '<button class="bom-add" id="bomAddRow">+ Add row</button></div>' +
            '<div id="bomRollBody" style="display:none"></div>' +
          '</div>' +
          '<div class="bom-panel">' +
            '<div class="bom-box"><div class="bom-lbl">Goes to the broker</div><div id="bomOrders"></div></div>' +
            '<div class="bom-box"><div class="bom-lbl bom-lbl-row"><span>Balance &amp; margin <span id="bomUnit" style="text-transform:none;letter-spacing:0"></span>' +
              '<a href="#" class="bom-rf" id="bomRefresh" title="Read the balance and the prices again">↻</a></span><span class="bom-at" id="bomFundsAt"></span></div><div id="bomMargin"></div></div>' +
            '<div class="bom-box"><div id="bomCharges"></div></div>' +
          '</div>' +
          '<div class="bom-pw" id="bomPw">Order password: <input type="password" id="bomPwInput" autocomplete="off">' +
            '<button class="bom-btn go" id="bomSend">Send to broker</button><button class="bom-btn" id="bomPwCancel">Cancel</button>' +
            '<span class="bom-note" style="color:#991b1b">Enter sends · Esc goes back (nothing sent)</span></div>' +
          '<div class="bom-f"><span class="bom-note" id="bomFootNote">Market and limit orders (day). Keep overnight = limit orders that stay until filled. The broker makes the final margin check.</span>' +
            '<label class="bom-ov" id="bomOvWrap" title="Limit orders only. The order stays until it fills or you cancel it — placed again each session (Fyers: GTT; MOSL: held by the WMS service)"><input type="checkbox" id="bomOvernight"> Keep overnight</label>' +
            '<div style="display:flex;gap:8px"><button class="bom-btn" id="bomClear" title="Remove all rows and start again">Clear</button><button class="bom-btn" id="bomCancel">Close</button><button class="bom-btn go" id="bomPlace" disabled>Place</button></div></div>' +
        '</div>' +
        '<div id="bomToday" class="bom-b bom-today" style="display:none;flex:1"></div>' +
        (GTT_TEST ? '<div id="bomGtt" class="bom-b" style="display:none;flex:1"></div><div id="bomMosl" class="bom-b" style="display:none;flex:1"></div>' : '') +
      '</div>';
    document.body.appendChild(ov);

    // Clicking outside does NOT close the modal (owner, 07-Nov) — only × / Close / Esc.
    document.getElementById('bomClose').addEventListener('click', bomClose);
    document.getElementById('bomCancel').addEventListener('click', bomClose);
    document.getElementById('bomRows').addEventListener('click', function (e) {
      var c = e.target.closest('.bom-side'); if (!c) return;
      var r = rowById(Number(c.dataset.rid)); if (!r) return;
      r.forceSide = r.forceSide === 'SELL' ? 'BUY' : 'SELL';
      r.lots = -r.lots || 0; r.qty = -r.qty || 0;
      renderRows(); renderPanel();
    });
    document.getElementById('bomAddRow').addEventListener('click', function () { var id = addRow(BOM.rows[BOM.rows.length - 1]); focusTrader(id); });
    document.getElementById('bomClear').addEventListener('click', function () { if (BOM.tab === 'roll') { BOM.roll.tick = {}; renderRoll(); closePassword(); } else clearRows(); });
    document.getElementById('bomRefresh').addEventListener('click', function (e) { e.preventDefault(); refreshAll(); });
    document.getElementById('bomPlace').addEventListener('click', openPassword);
    document.getElementById('bomOvernight').addEventListener('change', renderPanel);   // 21-Dec: overnight (CARRY) orders, limit only
    document.getElementById('bomSend').addEventListener('click', send);
    document.getElementById('bomPwCancel').addEventListener('click', closePassword);
    document.getElementById('bomPwInput').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); send(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePassword(); }
    });
    ov.querySelectorAll('.bom-tab').forEach(function (b) { b.addEventListener('click', function () { setTab(b.dataset.tab); }); });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !ov.classList.contains('show')) return;
      if (e.defaultPrevented) return;   // Esc already used (e.g. leaving an "=" calculation) — keep the modal open
      if (document.getElementById('bomPw').classList.contains('show')) { closePassword(); return; }
      if (document.querySelector('#bomOverlay .wms-dd.show, #bomOverlay .wms-tag-dd.show')) return;  // let the dropdown close first
      bomClose();
    });
  }

  // ---------------------------------------------------------------------------
  // Open / close
  // ---------------------------------------------------------------------------
  async function bomOpen() {
    ensureShell();
    if (window.wmsRefData && !wmsRefData.ready && typeof wmsLoadRefData === 'function') await wmsLoadRefData();
    document.getElementById('bomOverlay').classList.add('show');
    document.getElementById('bomUnit').textContent = '(' + unitDesc() + ')';
    setTab('new');
    await loadAccounts();
    if (!BOM.rows.length) addRow();
    renderPanel();
    var first = BOM.rows[0];
    if (first) focusRow(first.id);
  }
  function bomClose() {
    var ov = document.getElementById('bomOverlay');
    if (ov) ov.classList.remove('show');
    closePassword();
    stopPoll();
  }
  window.bomOpen = bomOpen;
  window.bomClose = bomClose;

  function setTab(t) {
    BOM.tab = t;
    document.querySelectorAll('#bomOverlay .bom-tab').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === t); });
    document.getElementById('bomNew').style.display = t === 'new' || t === 'roll' ? 'flex' : 'none';
    document.getElementById('bomToday').style.display = t === 'today' ? 'block' : 'none';
    if (GTT_TEST) { document.getElementById('bomGtt').style.display = t === 'gtt' ? 'block' : 'none'; if (t === 'gtt') { document.getElementById('bomNew').style.display = 'none'; gttRender(); } }
    if (GTT_TEST) { document.getElementById('bomMosl').style.display = t === 'mosl' ? 'block' : 'none'; if (t === 'mosl') { document.getElementById('bomNew').style.display = 'none'; moslRender(); } }
    document.getElementById('bomNewBody').style.display = t === 'roll' ? 'none' : 'block';
    document.getElementById('bomRollBody').style.display = t === 'roll' ? 'block' : 'none';
    document.getElementById('bomOvWrap').style.display = t === 'roll' ? 'none' : 'flex';
    closePassword();
    // The Rollover tab always starts fresh (owner, 12-Nov): no ticks, no old progress lines, the list read again.
    if (t === 'roll') { BOM.roll.tick = {}; BOM.roll.progress = {}; BOM.roll.loaded = false; showMsg('Rolls go as market orders, exit and entry together. The broker makes the final checks.'); loadRoll(); }
    else if (t === 'new') showMsg('Market and limit orders (day). Keep overnight = limit orders that stay until filled. The broker makes the final margin check.');
    if (t === 'today') loadToday(); else { stopPoll(); setDone(''); }
    renderPanel();
  }

  // ---------------------------------------------------------------------------
  // Accounts (login status — never a token)
  // ---------------------------------------------------------------------------
  async function loadAccounts() {
    var box = document.getElementById('bomAccs');
    var rows = typeof wmsReadLoginStatus === 'function' ? await wmsReadLoginStatus() : null;
    if (!rows) { box.innerHTML = '<span class="bom-err">Could not read the account logins — reload the app.</span>'; BOM.accounts = []; return; }
    BOM.accounts = rows.filter(function (r) { return r.investor_id && r.broker_id && (r.broker_code === 'FYERS' || r.broker_code === 'MOSL'); });
    var keep = BOM.acct && BOM.accounts.find(function (r) { return r.investor_id === BOM.acct.investor_id && r.broker_id === BOM.acct.broker_id; });
    var pick = keep || BOM.accounts.find(function (r) { return canPlace(r); }) || null;
    renderAccounts();
    if (pick) selectAccount(pick.investor_id, pick.broker_id, !!keep);
    else { BOM.acct = null; renderPanel(); }
  }
  // MOSL accounts place too since 18-Dec (MOSL Plan 3.9.5 — wms-mosl live); any other broker comes later
  var PLACE_BROKERS = ['FYERS', 'MOSL'];
  function canPlace(r) { return r && PLACE_BROKERS.indexOf(r.broker_code) >= 0 && r.logged_in_today === true; }
  function renderAccounts() {
    var box = document.getElementById('bomAccs');
    if (!BOM.accounts.length) { box.innerHTML = '<span class="bom-note">No broker account with a login is set up.</span>'; return; }
    box.innerHTML = BOM.accounts.map(function (r) {
      var on = BOM.acct && r.investor_id === BOM.acct.investor_id && r.broker_id === BOM.acct.broker_id;
      var state = PLACE_BROKERS.indexOf(r.broker_code) < 0
        ? (r.logged_in_today ? '● Logged in · ' : '○ ') + r.broker_code + ' orders come later'
        : (r.logged_in_today ? '● Live' : '○ Offline · not logged in today');
      var brk = r.broker_code === 'FYERS' ? 'Fyers' : r.broker_code;
      return '<button type="button" class="bom-acc' + (on ? ' on' : '') + (canPlace(r) ? '' : ' off') + '"' +
        (canPlace(r) ? ' data-inv="' + r.investor_id + '" data-brk="' + r.broker_id + '"' : ' disabled') + '>' +
        '<b>' + esc((r.investor_short || r.account) + ' › ' + brk) + '</b><i>' + esc(state) + '</i></button>';
    }).join('');
    box.querySelectorAll('.bom-acc[data-inv]').forEach(function (b) {
      b.addEventListener('click', function () { selectAccount(b.dataset.inv, b.dataset.brk); });
    });
  }
  function selectAccount(investorId, brokerId, keepRows) {
    var r = BOM.accounts.find(function (a) { return a.investor_id === investorId && a.broker_id === brokerId; });
    if (!canPlace(r)) return;
    var changed = !BOM.acct || BOM.acct.investor_id !== investorId || BOM.acct.broker_id !== brokerId;
    BOM.acct = r;
    // Traders = investors with an account at THIS broker (Plan decision 7; the server checks again).
    BOM.traders = Object.keys(wmsRefData.ibaRatesMap || {}).map(function (k) { return k.split('|'); })
      .filter(function (p) { return p[1] === brokerId; })
      .map(function (p) { return { id: p[0], name: invName(p[0]) }; })
      .sort(function (a, b) { return a.id === investorId ? -1 : b.id === investorId ? 1 : a.name.localeCompare(b.name); });
    renderAccounts();
    if (changed && !keepRows) {
      BOM.rows.forEach(function (row) { if (!BOM.traders.some(function (t) { return t.id === row.trader_id; })) row.trader_id = investorId; });
      renderRows();
    }
    loadFunds();
    if (BOM.tab === 'roll' && changed) { BOM.roll.loaded = false; BOM.roll.broker = null; BOM.roll.tick = {}; BOM.roll.progress = {}; loadRoll(); }
    renderPanel();
  }

  // Speed (owner, 11-Nov): the Fyers balance and the liquid margin (WMS's own data) are read at the
  // same time, and the last good reading for this account is shown at once while a fresh one loads.
  async function loadFunds() {
    if (!BOM.acct) return;
    var acct = BOM.acct, key = acct.investor_id + '|' + acct.broker_id, cached = BOM.fundsCache[key];
    if (cached) { BOM.funds = cached; BOM.fundsBusy = false; BOM.fundsRefreshing = true; }
    else { BOM.fundsBusy = true; BOM.fundsRefreshing = false; }
    renderPanel();
    var liqP = liquidMargin(acct);                       // starts now, alongside the broker call
    var next;
    try {
      var r = await fetch(window.SUPABASE_URL + '/functions/v1/wms-broker-order', {
        method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'funds', investor_id: acct.investor_id, broker_id: acct.broker_id }) });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) { next = { error: j.error || ('HTTP ' + r.status) }; }
      else {
        var line = function (re) { var l = (j.funds || []).find(function (x) { return re.test(x.title); }); return l ? (l.equity + l.commodity) : null; };
        // MOSL (21-Dec, read by wms-mosl): no "limit at start of the day" — its Total Margin (A) is shown in that row instead
        next = { at: j.as_of, broker: j.broker || 'FYERS', available: line(/^available balance$/i),
                 startLimit: j.broker === 'MOSL' ? line(/^total balance$/i) : line(/^limit at start of the day$/i),
                 total: line(/^total balance$/i), used: line(/^utilized amount$/i), holdings: j.holdings || [] };
        next.liquid = await liqP;
        next.fnoUsed = fnoUsedEstimate(acct);
        BOM.fundsCache[key] = next;
      }
    } catch (e) { next = { error: e.message }; }
    if (BOM.acct !== acct) return;                       // the account was changed meanwhile
    BOM.funds = next; BOM.fundsBusy = false; BOM.fundsRefreshing = false; renderPanel();
  }
  // Liquid margin = WMS holding × current price × (1 − haircut %), over the few securities that carry a
  // haircut for THIS broker (Master Data › security › Collateral haircut %). Blank / NULL = not counted.
  // Holdings come from WMS itself (owner, 07-Nov): equity/ETF/SGB from the app's loaded transactions
  // for this investor at this broker; mutual funds from mf_trades (demat at this broker). Price: the
  // app's live price, else the latest NAV (MF) or last traded price. Returns { value, parts[] } or null.
  async function liquidMargin(acct) {
    try {
      var inv = acct.investor_id, brk = acct.broker_id;
      // The haircut list is read once and kept for 10 minutes (it only changes in Master Data).
      if (!BOM.haircutSecs || Date.now() - BOM.haircutSecs.t > 600000) {
        BOM.haircutSecs = { t: Date.now(), p: fetch(window.SUPABASE_URL + '/rest/v1/securities_db?select=id,symbol,security_type,collateral_haircuts&collateral_haircuts=not.is.null',
          { headers: wmsHeaders() }).then(function (x) { return x.json(); }) };
      }
      var secs = await BOM.haircutSecs.p;
      if (!Array.isArray(secs)) { BOM.haircutSecs = null; return null; }
      var list = secs.map(function (sc) {
        var h = sc.collateral_haircuts && sc.collateral_haircuts[brk];
        var n = (h === null || h === undefined || h === '') ? NaN : Number(h);
        return isFinite(n) ? { id: sc.id, symbol: sc.symbol, haircut: n } : null;
      }).filter(Boolean);
      if (!list.length) return null;
      var ids = list.map(function (x) { return x.id; }).join(',');
      var b = (wmsRefData.brokerObjMap || {})[brk] || {};
      var brkNames = [String(b.name || '').toLowerCase(), String(b.broker_code || '').toLowerCase()].filter(Boolean);
      var atBroker = function (d) { d = String(d || '').toLowerCase().trim(); return !!d && brkNames.some(function (n) { return n === d || n.indexOf(d) === 0 || d.indexOf(n) === 0; }); };
      var [mf, navs] = await Promise.all([
        fetch(window.SUPABASE_URL + '/rest/v1/mf_trades?select=security_id,txn_type,units,demat_broker&investor_id=eq.' + inv + '&security_id=in.(' + ids + ')', { headers: wmsHeaders() }).then(function (x) { return x.json(); }).catch(function () { return []; }),
        fetch(window.SUPABASE_URL + '/rest/v1/market_prices?select=security_id,close,price_date&security_type=eq.MF&resolution=eq.1D&security_id=in.(' + ids + ')&order=price_date.desc&limit=50', { headers: wmsHeaders() }).then(function (x) { return x.json(); }).catch(function () { return []; }),
      ]);
      var txns = typeof trTransactions !== 'undefined' ? trTransactions : [];
      var total = 0, parts = [];
      list.forEach(function (sc) {
        var mine = txns.filter(function (t) { return !t.dont_display && t.investor_id === inv && t.broker_id === brk &&
          (t.security_id === sc.id || String(t.short_symbol || t.symbol || '').replace(/^[A-Z]+:/, '').replace(/-EQ$/, '') === sc.symbol); });
        var qty = 0, px = 0, src = '';
        if (mine.length) {
          qty = wmsCalcAvgCost(mine).netQuantity;
          var lp = (typeof wmsLivePrices !== 'undefined' && wmsPxLive(wmsLivePrices[sc.symbol])) ? wmsLivePrices[sc.symbol].lp : 0;   // live only — never a saved price
          px = lp > 0 ? lp : Number(mine[mine.length - 1].price) || 0; src = lp > 0 ? 'live' : 'last trade';
        } else {
          (Array.isArray(mf) ? mf : []).forEach(function (m) {
            if (m.security_id !== sc.id || !atBroker(m.demat_broker)) return;
            var tt = String(m.txn_type || '').toUpperCase(), u = Math.abs(Number(m.units) || 0);
            if (tt === 'REDEMPTION') qty -= u; else if (tt !== 'DIV_PAYOUT') qty += u;
          });
          var nv = (Array.isArray(navs) ? navs : []).find(function (x) { return x.security_id === sc.id; });
          px = nv ? Number(nv.close) || 0 : 0; src = nv ? 'NAV ' + nv.price_date : 'no NAV';
        }
        if (!(qty > 0) || !(px > 0)) return;
        var v = qty * px * (1 - sc.haircut / 100);
        total += v;
        parts.push(sc.symbol + ': ' + (Number.isInteger(qty) ? qtyFmt(qty) : qty.toFixed(3)) + ' × ' + price2(px) + ' (' + src + '), less ' + sc.haircut.toFixed(1) + '% haircut');
      });
      return { value: total, parts: parts };
    } catch (e) { BOM.haircutSecs = null; console.warn('liquid margin', e); return null; }
  }

  // Utilised in F&O — ESTIMATE for Fyers (owner, 07-Nov): FNO_USED_PCT of the account's open NSE F&O
  // exposure (all traders at this investor › broker). Fyers gives one combined "Utilized Amount" with
  // no segment split; MOSL's segment break-up will replace this with the actual figure (Plan v7 §3).
  // Exposure: futures = |net qty| × price; short options = |net qty| × strike; long options = 0
  // (premium already paid). MCX is left out (never short of MCX margin — owner).
  var FNO_USED_PCT = 30;
  function fnoUsedEstimate(acct) {
    var txns = typeof trTransactions !== 'undefined' ? trTransactions : [];
    var pos = {};
    txns.forEach(function (t) {
      if (t.dont_display || t.investor_id !== acct.investor_id || t.broker_id !== acct.broker_id) return;
      if (String(t.security_type || '').toUpperCase() !== 'NFO') return;
      var sym = String(t.symbol || '');
      if (/^MCX:/.test(sym) || String(t.exchange || '').toUpperCase() === 'MCX') return;
      var k = sym.replace(/^[A-Z]+:/, '');
      var q = Number(t.quantity) || 0;
      var ps = pos[k] || (pos[k] = { qty: 0, last: 0 });
      ps.qty += q; if (Number(t.price) > 0) ps.last = Number(t.price);
    });
    var exposure = 0, parts = [];
    Object.keys(pos).forEach(function (k) {
      var ps = pos[k]; if (!ps.qty) return;
      var opt = /(CE|PE)$/.test(k), v = 0, how = '';
      if (opt) {
        if (ps.qty > 0) return;                                   // long option: no margin
        var sec = (wmsRefData.securitiesNfo || []).find(function (x) { return String(x.symbol || '').replace(/^[A-Z]+:/, '') === k; });
        var strike = sec && Number(sec.strike_price) > 0 ? Number(sec.strike_price) : 0;
        if (!strike) return;
        v = Math.abs(ps.qty) * strike; how = 'strike ' + price2(strike);
      } else {
        var lp = (typeof wmsLivePrices !== 'undefined' && wmsPxLive(wmsLivePrices[k])) ? wmsLivePrices[k].lp : ps.last;   // live only
        v = Math.abs(ps.qty) * lp; how = price2(lp);
      }
      exposure += v; parts.push(k + ': ' + qtyFmt(ps.qty) + ' × ' + how);
    });
    return { exposure: exposure, value: exposure * FNO_USED_PCT / 100, parts: parts };
  }

  // ↻ in the Balance & margin heading: read the balance again AND the live prices (both margins move).
  function refreshAll() {
    loadFunds();
    if (BOM.tab === 'roll') { loadBrokerPositions(); rollPrices(); return; }
    var seen = {};
    BOM.rows.forEach(function (r) { if (r.symbol && !seen[r.symbol]) { seen[r.symbol] = 1; fetchLtp(r.symbol); } });
  }
  window.bomRefreshFunds = refreshAll;

  // ---------------------------------------------------------------------------
  // Rows
  // ---------------------------------------------------------------------------
  // A new row copies the row before it (trader, symbol, lots, qty, price, tags), as Add Trade does.
  function newRow(from) {
    var r = { id: BOM.seq++, trader_id: BOM.acct ? BOM.acct.investor_id : null, symbol: '', display: '', security_id: null,
              security_type: 'EQUITY', asset_class: null, exchange: 'NSE', lot_size: 1, lots: 0, qty: 0, price: 0, tags: [] };
    if (from) {
      ['trader_id', 'symbol', 'display', 'security_id', 'security_type', 'asset_class', 'exchange', 'lot_size', 'lots', 'qty', 'price']
        .forEach(function (k) { r[k] = from[k]; });
      r.tags = from.tags.slice();
    }
    return r;
  }
  function addRow(from) { var r = newRow(from); BOM.rows.push(r); renderRows(); renderPanel(); return r.id; }
  function clearRows() {
    BOM.rows = [newRow()]; renderRows(); renderPanel(); closePassword();
    showMsg('Market and limit orders (day). Keep overnight = limit orders that stay until filled. The broker makes the final margin check.');
    focusRow(BOM.rows[0].id);
  }
  function focusTrader(id) { setTimeout(function () { var el = document.querySelector('.bom-tr[data-rid="' + id + '"]'); if (el) el.focus(); }, 30); }
  function removeRow(id) {
    if (BOM.rows.length <= 1) { BOM.rows = [newRow()]; } else BOM.rows = BOM.rows.filter(function (r) { return r.id !== id; });
    renderRows(); renderPanel();
  }
  function focusRow(id) { setTimeout(function () { var el = document.querySelector('.bom-sym-in[data-rid="' + id + '"]'); if (el) el.focus(); }, 30); }
  function rowById(id) { return BOM.rows.find(function (r) { return r.id === id; }); }

  function renderRows() {
    var tb = document.getElementById('bomRows');
    if (!tb) return;
    tb.innerHTML = BOM.rows.map(function (r) {
      var tOpts = BOM.traders.map(function (t) { return '<option value="' + t.id + '"' + (t.id === r.trader_id ? ' selected' : '') + '>' + esc(t.name) + '</option>'; }).join('');
      var nfo = r.lot_size > 1;
      return '<tr data-row-id="' + r.id + '" data-rid="' + r.id + '">' +
        '<td data-mlabel="Trader"><select class="bom-tr" data-rid="' + r.id + '">' + tOpts + '</select></td>' +
        '<td data-mlabel="Symbol" class="bom-sym"><input type="text" class="bom-sym-in" data-rid="' + r.id + '" placeholder="Search…" autocomplete="off" value="' + esc(r.display || r.symbol) + '">' +
          '<div class="wms-dd" id="bomSymDd_' + r.id + '"></div><div class="bom-sub" id="bomSymSub_' + r.id + '">' + symSub(r) + '</div></td>' +
        '<td data-mlabel="Lots"><input type="text" inputmode="numeric" class="bom-lots r wms-input-number" data-rid="' + r.id + '" value="' + (nfo && r.lots ? r.lots : '') + '"' + (nfo ? '' : ' disabled') + '><div class="bom-sub" id="bomBalL_' + r.id + '"></div></td>' +
        '<td data-mlabel="Qty"><input type="text" class="bom-qty r wms-input-number" data-rid="' + r.id + '" value="' + fmtQ(r.qty) + '"><div class="bom-sub" id="bomBalQ_' + r.id + '"></div></td>' +
        '<td data-mlabel="Price"><input type="text" class="bom-px r wms-input-number" data-rid="' + r.id + '" inputmode="decimal" placeholder="market" value="' + (r.price ? price2(r.price) : '') + '"></td>' +
        '<td data-mlabel="Value"><div class="bom-val" id="bomVal_' + r.id + '" title="Qty × price (market orders: × LTP). Read only."></div><div class="bom-sub" id="bomValSub_' + r.id + '"></div></td>' +
        '<td data-mlabel="Tags" style="position:relative"><input type="text" class="bom-tag-in" data-rid="' + r.id + '" placeholder="Tags…" autocomplete="off">' +
          '<div class="wms-tag-pills" id="bomTagPills_' + r.id + '"></div><div class="wms-tag-dd" id="bomTagDd_' + r.id + '"></div></td>' +
        '<td><button class="bom-del" data-rid="' + r.id + '" title="Remove row">🗑</button></td></tr>';
    }).join('');
    BOM.rows.forEach(function (r) { wireRow(r); showBalance(r); });
  }

  function symSub(r) {
    if (!r.symbol) return '';
    var bits = [];
    if (r.lot_size > 1) bits.push('lot ' + r.lot_size);
    if (BOM.ltp[r.symbol]) bits.push('LTP ' + price2(BOM.ltp[r.symbol]));
    // A row filled in from a screen row is locked to its side (Trade From Rows): the lots you type
    // are bought or sold as shown; click the chip to switch side.
    var chip = r.forceSide ? '<span class="bom-side ' + (r.forceSide === 'SELL' ? 's' : 'b') + '" data-rid="' + r.id + '" title="Side of this row — click to switch">' + r.forceSide + '</span> ' : '';
    return chip + esc(bits.join(' · '));
  }

  function wireRow(r) {
    var q = function (cls) { return document.querySelector('.' + cls + '[data-rid="' + r.id + '"]'); };
    var trSel = q('bom-tr'), symIn = q('bom-sym-in'), lotsIn = q('bom-lots'), qtyIn = q('bom-qty'), pxIn = q('bom-px'), tagIn = q('bom-tag-in'), del = q('bom-del');

    trSel.addEventListener('change', function () { r.trader_id = trSel.value; showBalance(r); autoTags(r); renderPanel(); });

    // Symbol search — the app's shared search (same as Add Trade): securities cache + Fyers option lookup.
    var dd = document.getElementById('bomSymDd_' + r.id);
    BOM.ddCtrls[r.id] = wmsDropdown(symIn, dd, {
      onSelect: function (el) { pickResult(r, parseInt(el.dataset.idx, 10)); },
      itemSelector: '.wms-dd-item', closeOnSelect: true, blurDelay: 200, escClearsInput: false });
    var timer = null;
    symIn.addEventListener('input', function () {
      clearTimeout(timer);
      var text = symIn.value.trim();
      if (text.length < 2) { BOM.ddCtrls[r.id].close(); return; }
      timer = setTimeout(function () { search(r, text); }, 250);
    });
    dd.addEventListener('mousedown', function (e) {
      var it = e.target.closest('.wms-dd-item'); if (!it) return;
      e.preventDefault(); pickResult(r, parseInt(it.dataset.idx, 10)); BOM.ddCtrls[r.id].close();
    });

    // Lots ↔ Qty exactly as Add Trade: lots × lot size → qty; qty edit updates lots. Signed: + buy, − sell.
    var sideSign = function (v) { return r.forceSide === 'SELL' ? -Math.abs(v) : r.forceSide === 'BUY' ? Math.abs(v) : v; };
    lotsIn.addEventListener('input', function () {
      r.lots = sideSign(Math.trunc(num(lotsIn.value)));
      if (r.lot_size > 1) { r.qty = r.lots * r.lot_size; qtyIn.value = fmtQ(r.qty); }
      renderPanel();
    });
    qtyIn.addEventListener('focus', function () { qtyIn.value = r.qty ? String(r.qty) : ''; });
    qtyIn.addEventListener('blur', function () { qtyIn.value = fmtQ(r.qty); });
    qtyIn.addEventListener('input', function () {
      r.qty = sideSign(Math.trunc(num(qtyIn.value)));
      if (r.lot_size > 1) { r.lots = r.qty / r.lot_size; lotsIn.value = r.lots ? (Number.isInteger(r.lots) ? r.lots : r.lots.toFixed(2)) : ''; }
      else r.lots = r.qty;
      renderPanel();
    });
    pxIn.addEventListener('input', function () { r.price = Math.max(0, num(pxIn.value)); renderPanel(); });
    pxIn.addEventListener('focus', function () { pxIn.value = r.price ? String(r.price) : ''; });
    pxIn.addEventListener('blur', function () { pxIn.value = r.price ? price2(r.price) : ''; });

    BOM.tagCtrls[r.id] = wmsTagInput(tagIn, document.getElementById('bomTagPills_' + r.id), document.getElementById('bomTagDd_' + r.id),
      { tags: r.tags, existingTags: wmsRefData.tags || [], onChange: function () {} });
    

    // Tab on the last field adds a row (Add Trade behaviour).
    tagIn.addEventListener('keydown', function (e) {
      if (e.key === 'Tab' && !e.shiftKey && BOM.rows[BOM.rows.length - 1] === r) {
        var typed = tagIn.value.trim();
        if (typed && r.tags.indexOf(typed) < 0) { r.tags.push(typed); tagIn.value = ''; }
        e.preventDefault();
        var id = addRow(r); focusTrader(id);
      }
    });
    del.addEventListener('click', function () { removeRow(r.id); });
  }

  async function search(r, text) {
    var dd = document.getElementById('bomSymDd_' + r.id);
    var ctrl = BOM.ddCtrls[r.id];
    var parsed = typeof wmsParseOptionsQuery === 'function' ? wmsParseOptionsQuery(text) : null;
    var items = [];
    try {
      if (parsed) {
        dd.innerHTML = '<div style="padding:8px;color:#a0aec0;font-size:11px">Searching options…</div>'; ctrl.show();
        var cands = wmsBuildOptionsCandidates(parsed.underlying, parsed.strike, parsed.optionType, parsed.expiryHint);
        var data = cands.length ? await window.fyersCall({ action: 'quotes', symbols: cands }) : null;
        ((data && data.d) || []).forEach(function (it) {
          if (it.v && it.v.lp > 0) items.push({ kind: 'opt', fy: it.v.symbol, lp: it.v.lp,
            label: wmsFormatOptionsDisplay(it.v.symbol, parsed.underlying, parsed.strike, parsed.optionType) });
        });
      } else {
        if (!wmsRefData.securitiesCmReady || !wmsRefData.securitiesNfoReady) {
          dd.innerHTML = '<div style="padding:8px;color:#a0aec0;font-size:11px">Loading securities…</div>'; ctrl.show();
          if (!wmsRefData.securitiesCmReady) await wmsLoadSecuritiesCm(0, { all: true });
          if (!wmsRefData.securitiesNfoReady) await wmsLoadSecuritiesNfo();
        }
        wmsSearchSecurities(text).forEach(function (s) { items.push({ kind: s._isNfo ? 'nfo' : 'cm', s: s }); });
      }
    } catch (e) { dd.innerHTML = '<div style="padding:8px;color:#b91c1c;font-size:11px">Search failed: ' + esc(e.message) + '</div>'; ctrl.show(); return; }
    BOM.ddItems[r.id] = items;
    dd.innerHTML = items.length ? items.map(function (it, i) {
      if (it.kind === 'opt') return '<div class="wms-dd-item nfo" data-idx="' + i + '">' + esc(it.label) + ' <span class="sub">₹' + it.lp.toFixed(2) + '</span></div>';
      var s = it.s;
      return '<div class="wms-dd-item' + (it.kind === 'nfo' ? ' nfo' : '') + '" data-idx="' + i + '">' + esc(s.symbol) +
        (s.expiry_date ? ' <span class="sub">exp ' + esc(s.expiry_date) + '</span>' : (s.company_name ? '<span class="sub">' + esc(s.company_name) + '</span>' : '')) + '</div>';
    }).join('') : '<div style="padding:8px;color:#a0aec0;font-size:11px">No matches</div>';
    ctrl.show(); ctrl.resetIdx && ctrl.resetIdx();
  }

  function pickResult(r, idx) {
    var it = (BOM.ddItems[r.id] || [])[idx];
    if (!it) return;
    var sec = null;
    if (it.kind === 'opt') {
      sec = (wmsRefData.securitiesNfo || []).find(function (x) { return x.symbol === it.fy; });
      if (!sec) {
        showMsg('“' + it.label + '” is not in the contract list yet — open it once in Add Trade or the Watchlist, then pick it here.', true);
        return;
      }
      BOM.ltp[sec.symbol] = it.lp;
    } else sec = it.s;
    if (it.kind === 'cm') {
      var ts = tradeSymbolOf(sec);
      if (!ts) { showMsg(sec.symbol + ' has no NSE or BSE trading symbol — it cannot be ordered here.', true); return; }
      Object.assign(r, { symbol: ts.symbol, display: ts.display, security_id: sec.id, security_type: sec.security_type || 'EQUITY',
                         asset_class: sec.asset_class || null, exchange: ts.exchange, lot_size: Number(sec.lot_size) > 1 ? Number(sec.lot_size) : 1 });   // master lot size, as Add Trade (SME stocks trade in lots)
    } else {
      Object.assign(r, { symbol: sec.symbol, display: sec.symbol, security_id: sec.id, security_type: 'NFO',
                         asset_class: isOption(sec.symbol) ? 'OPTIONS' : 'FUTURES', exchange: sec.exchange || 'NSE', lot_size: sec.lot_size || 1 });
    }
    r.lots = 0; r.qty = 0;
    renderRows(); autoTags(r); fetchLtp(r.symbol);
    setTimeout(function () {
      var el = document.querySelector((r.lot_size > 1 ? '.bom-lots' : '.bom-qty') + '[data-rid="' + r.id + '"]');
      if (el) el.focus();
    }, 30);
    renderPanel();
  }

  async function fetchLtp(sym) {
    if (!sym || !window.fyersCall) return;
    try {
      var d = await window.fyersCall({ action: 'quotes', symbols: [sym] });
      var v = d && d.d && d.d[0] && d.d[0].v;
      if (v && v.lp > 0) { BOM.ltp[sym] = v.lp; BOM.rows.forEach(function (r) { if (r.symbol === sym) { var s = document.getElementById('bomSymSub_' + r.id); if (s) s.innerHTML = symSub(r); } }); renderPanel(); }
    } catch (_) { /* the estimate shows "price needed" */ }
  }

  function autoTags(r) {
    if (!BOM.acct || !r.security_id || r.tags.length) return;
    var txns = typeof trTransactions !== 'undefined' ? trTransactions : [];
    var found = wmsFindMatchingTags(txns, BOM.acct.investor_id, r.trader_id || BOM.acct.investor_id, r.symbol);
    if (found.length) { found.forEach(function (t) { r.tags.push(t); }); var c = BOM.tagCtrls[r.id]; if (c && c.refresh) c.refresh(); }
  }

  // The trader's current holding at this account ("Bal:"), as Add Trade shows it.
  function showBalance(r) {
    var lq = document.getElementById('bomBalQ_' + r.id), ll = document.getElementById('bomBalL_' + r.id);
    if (!lq || !BOM.acct || !r.security_id) { if (lq) lq.textContent = ''; if (ll) ll.textContent = ''; return; }
    var txns = typeof trTransactions !== 'undefined' ? trTransactions : [];
    var bare = function (s) { return String(s || '').replace(/^[A-Z]+:/, '').replace(/-EQ$/, ''); };
    var mine = txns.filter(function (t) {
      return t.investor_id === BOM.acct.investor_id && t.broker_id === BOM.acct.broker_id && (t.trader_id || t.investor_id) === r.trader_id &&
             bare(t.symbol) === bare(r.symbol) && !t.dont_display;
    });
    var bal = mine.length ? wmsCalcAvgCost(mine).netQuantity : 0;
    lq.textContent = bal ? 'Bal: ' + qtyFmt(bal) : '';
    if (ll) ll.textContent = bal && r.lot_size > 1 ? 'Bal: ' + Math.round(bal / r.lot_size) + ' lots' : '';
  }

  // ---------------------------------------------------------------------------
  // The live panel: grouping (Order Aggregation Rules v4), margin, charges
  // ---------------------------------------------------------------------------
  // The grouping shown here follows the same rule the server applies (bo_core.ts planOrders):
  // key = symbol + side + price; one line per trader; MCX in lots, NSE/BSE in units; 0 lots left out.
  function overnight() { var c = document.getElementById('bomOvernight'); return !!(c && c.checked && BOM.tab !== 'roll'); }
  function plan() {
    if (BOM.tab === 'roll') return rollOrders();
    var problems = [], groups = {}, order = [];
    BOM.rows.forEach(function (r, i) {
      if (!r.symbol && !r.qty) return;                          // empty row
      var n = 'Row ' + (i + 1);
      if (!r.symbol) { problems.push(n + ': pick a symbol'); return; }
      if (!r.qty) return;                                       // 0 lots: left out
      var lots = r.lot_size > 1 ? r.qty / r.lot_size : r.qty;
      if (!Number.isInteger(lots)) { problems.push(n + ': qty must be whole lots of ' + r.lot_size); return; }
      if (!r.trader_id) { problems.push(n + ': pick a trader'); return; }
      var side = r.qty < 0 ? 'SELL' : 'BUY';
      var key = [r.symbol, side, r.price > 0 ? 'L@' + r.price : 'MKT'].join('|');
      var g = groups[key];
      if (!g) { g = groups[key] = { key: key, symbol: r.symbol, display: r.display || r.symbol, side: side, price: r.price > 0 ? r.price : 0,
                                    lot_size: r.lot_size, exchange: r.exchange, security_id: r.security_id, security_type: r.security_type,
                                    asset_class: r.asset_class, lots: 0, lines: [] }; order.push(key); }
      var ln = g.lines.find(function (l) { return l.trader_id === r.trader_id; });
      if (ln) ln.lots += Math.abs(lots); else g.lines.push({ trader_id: r.trader_id, lots: Math.abs(lots) });
      g.lots += Math.abs(lots);
    });
    var list = order.sort().map(function (k) { return groups[k]; });
    if (overnight()) list.forEach(function (g) { if (!g.price) problems.push(g.display + ': Keep overnight needs a limit price (no market orders overnight)'); });
    list.forEach(function (g) {
      g.units = g.lots * g.lot_size;
      g.brokerQty = g.exchange === 'MCX' ? g.lots : g.units;
      g.estPrice = g.price || BOM.ltp[g.symbol] || 0;
    });
    return { orders: list, problems: problems };
  }

  // The account's open position in a symbol (all traders at this investor › broker), signed units.
  function openPosition(sym) {
    var txns = typeof trTransactions !== 'undefined' ? trTransactions : [];
    var bare = function (x) { return String(x || '').replace(/^[A-Z]+:/, '').replace(/-EQ$/, ''); };
    var k = bare(sym), q = 0;
    txns.forEach(function (t) {
      if (t.dont_display || t.investor_id !== BOM.acct.investor_id || t.broker_id !== BOM.acct.broker_id) return;
      if (bare(t.symbol) === k) q += Number(t.quantity) || 0;
    });
    return q;
  }

  // Margin only for the part of an order that OPENS or ADDS to a position (owner, 07-Nov):
  // an order that exits the account's open position (sell against a long, buy against a short)
  // needs no margin for the units it closes; any units beyond it (a flip) are charged as new.
  // Orders in this batch on the same symbol use up the open position in turn.
  function marginNeeded(orders) {
    var left = {}, need = 0, unknown = false, freed = 0;
    orders.forEach(function (g) {
      if (!(g.symbol in left)) left[g.symbol] = openPosition(g.symbol);
      var pos = left[g.symbol], signed = g.side === 'SELL' ? -g.units : g.units;
      var closing = (pos > 0 && signed < 0) || (pos < 0 && signed > 0) ? Math.min(Math.abs(pos), g.units) : 0;
      left[g.symbol] = pos + signed;
      g.closingUnits = closing;
      var m = marginFor(g, g.units - closing);
      if (m == null) unknown = true; else need += m;
      if (closing) freed += closing;
    });
    return { need: need, unknown: unknown };
  }

  function marginFor(g, units) {
    if (!g.estPrice) return null;
    if (units == null) units = g.units;
    var value = units * g.estPrice;
    if (g.security_type !== 'NFO') return value;                                // cash equity: full value
    if (isOption(g.symbol) && g.side === 'BUY') return value;                   // option buy: full premium
    var pct = typeof wmsGetMarginRate === 'function' ? Number(wmsGetMarginRate(BOM.acct.investor_id, BOM.acct.broker_id)) || 0 : 0;
    return value * pct / 100;                                                    // futures, option sell: the account's margin %
  }

  function chargesFor(g) {
    if (!g.estPrice) return null;
    var holder = BOM.acct.investor_id, broker = BOM.acct.broker_id;
    var row = { gross_amount: wmsRoundMoney(g.units * g.estPrice), security_type: g.security_type, asset_class: g.asset_class,
                symbol: g.symbol, exchange: g.exchange, transaction_type: g.side, security_id: g.security_id, trader_id: holder,
                price: g.estPrice, quantity: g.side === 'SELL' ? -g.units : g.units, lots: g.lots };
    wmsAutoCalcCharges(row, { ibaRatesMap: wmsRefData.ibaRatesMap, regCharges: wmsRefData.regCharges, investorId: holder, brokerId: broker, preserveExisting: false });
    return { brokerage: row.brokerage || 0, stt: row.stt || 0, other: row.other_charges || 0, gst: row.gst || 0, total: row.total_charges || 0,
             traders: g.lines.filter(function (l) { return l.trader_id !== holder; }).map(function (l) {
               var u = l.lots * g.lot_size;
               return { id: l.trader_id, amt: wmsCalcTraderCharges({ ibaRatesMap: wmsRefData.ibaRatesMap, investorId: holder, brokerId: broker, traderId: l.trader_id,
                 securityType: g.security_type, assetClass: g.asset_class, securityId: g.security_id, symbol: g.symbol,
                 gross: u * g.estPrice, price: g.estPrice, quantity: g.side === 'SELL' ? -u : u, lots: l.lots }) || 0 }; }) };
  }

  // Read-only order value per row (owner, 11-Nov): qty × price; a market row uses the LTP.
  function rowValues() {
    BOM.rows.forEach(function (r) {
      var el = document.getElementById('bomVal_' + r.id), sub = document.getElementById('bomValSub_' + r.id);
      if (!el) return;
      var px = r.price > 0 ? r.price : (BOM.ltp[r.symbol] || 0);
      var ok = r.symbol && r.qty && px;
      el.textContent = ok ? price2(Math.abs(r.qty) * px) : '';
      if (sub) sub.textContent = ok && !(r.price > 0) ? 'at LTP' : (r.symbol && r.qty && !px ? 'price needed' : '');
    });
  }

  function renderPanel() {
    rowValues();
    var ordersEl = document.getElementById('bomOrders');
    if (!ordersEl) return;
    var placeBtn = document.getElementById('bomPlace');
    if (!BOM.acct) {
      ordersEl.innerHTML = '<span class="bom-note">Pick a live account first.</span>';
      document.getElementById('bomMargin').innerHTML = ''; document.getElementById('bomCharges').innerHTML = '';
      placeBtn.disabled = true; placeBtn.textContent = BOM.tab === 'roll' ? 'Roll' : 'Place'; return;
    }
    var p = plan();
    BOM.lastPlan = p;
    var mn = marginNeeded(p.orders), need = mn.need, unknown = mn.unknown;   // also marks exits on each order
    ordersEl.innerHTML = (p.problems.length ? p.problems.map(function (x) { return '<div class="bom-warn">' + esc(x) + '</div>'; }).join('') : '') +
      (p.orders.length ? p.orders.map(function (g) {
        return '<div class="bom-ord"><b class="' + (g.side === 'SELL' ? 'bom-sell' : 'bom-buy') + '">' + g.side + ' ' + qtyFmt(g.brokerQty) + (g.exchange === 'MCX' ? ' lots' : '') + '</b> ' + esc(g.display) +
          ' · ' + (g.price ? 'limit ' + price2(g.price) : 'market') + (overnight() ? ' · <b>overnight</b>' : '') +
          (g.closingUnits ? ' <span class="bom-note" title="Closes part or all of the open position: no margin for these units">(' +
            (g.closingUnits >= g.units ? 'exit' : 'exits ' + qtyFmt(g.closingUnits)) + ')</span>' : '') +
          '<div class="bom-split">' + g.lines.map(function (l) { return esc(invName(l.trader_id)) + ' ' + l.lots + (l.lots === 1 ? ' lot' : ' lots'); }).join(' · ') + '</div></div>';
      }).join('') : (p.problems.length ? '' : '<span class="bom-note">Nothing to send yet.</span>'));

    // Margin
    var f = BOM.funds, mHtml = '';
    var atEl = document.getElementById('bomFundsAt');
    if (atEl) atEl.textContent = BOM.fundsBusy ? 'reading…' : (f && f.at ? (typeof wmsLoginStamp === 'function' ? wmsLoginStamp(f.at) : f.at) : '') + (BOM.fundsRefreshing ? ' · refreshing…' : '');
    var kv = function (label, val, cls) { return '<div class="bom-kv' + (cls ? ' ' + cls : '') + '"><span>' + label + '</span><span>' + val + '</span></div>'; };
    if (f && f.error && !BOM.fundsBusy) mHtml += kv('Total available', '<span class="bom-err" title="' + esc(f.error) + '">could not read</span>');
    else {
      var fv = function (v) { return BOM.fundsBusy || !f ? '…' : (v == null ? '-' : amt(v)); };
      mHtml += kv(f && f.broker === 'MOSL' ? '<span title="MOSL: Total Margin (A) — cash + collateral after haircut">Total margin</span>' : 'Limit at start of the day', fv(f && f.startLimit)) +
               kv('Total available', fv(f && f.available)) +
               '';
      if (BOM.fundsBusy || !f) mHtml += kv('Max F&amp;O margin', '…');
      else if (!f.liquid) mHtml += kv('Max F&amp;O margin', '<span class="bom-note" title="Set a haircut % for this broker on the liquid securities (Master Data › security)">not set up</span>');
      else {
        var maxFno = f.liquid.value * 2, used = f.fnoUsed ? f.fnoUsed.value : 0;
        f.fnoAvail = maxFno - used;
        var liqTxt = amt(f.liquid.value).replace(/<[^>]+>/g, '');
        mHtml += kv('<span title="Liquid margin × 2">Max F&amp;O margin <span class="bom-note">(' + liqTxt + ' × 2)</span></span>',
                   '<span title="' + esc('Liquid margin ' + amt(f.liquid.value).replace(/<[^>]+>/g, '') + ' × 2\n' + (f.liquid.parts.join('\n') || 'none')) + '">' + amt(maxFno) + '</span>') +
                 kv('<span title="Estimate: ' + FNO_USED_PCT + '% of the open NSE F&amp;O exposure in this account (MOSL will give the actual)">− Utilised in F&amp;O (est. ' + FNO_USED_PCT + '%)</span>',
                   '<span title="' + esc('Exposure ' + amt(f.fnoUsed ? f.fnoUsed.exposure : 0).replace(/<[^>]+>/g, '') + ' × ' + FNO_USED_PCT + '%\n' + ((f.fnoUsed && f.fnoUsed.parts.join('\n')) || 'no open NSE F&O')) + '">' + amt(used) + '</span>') +
                 kv('= Total F&amp;O margin available', amt(f.fnoAvail), 'tot');
      }
    }
    mHtml += '<div class="bom-kv"><span>Margin needed (estimate)</span><span>' + (unknown ? '<span class="bom-warn">price needed</span>' : amt(need)) + '</span></div>';
    // Check: against Total F&O margin available (owner, 07-Nov), not Total available.
    if (f && !f.error && f.liquid && f.fnoAvail != null && !unknown && p.orders.length) {
      mHtml += need > f.fnoAvail
        ? '<div class="bom-kv"><span>Check</span><span class="bom-warn">more than F&amp;O available</span></div>'
        : '<div class="bom-kv"><span>Check</span><span class="bom-ok">within F&amp;O available</span></div>';
    }
    document.getElementById('bomMargin').innerHTML = mHtml;

    // Charges — split Self (the account holder's own lines) | Traders, by units, exactly as booking
    // splits an order across its lines (bo_core splitMoney: each charge shared by units).
    var keys = ['brokerage', 'stt', 'other', 'total'];        // other = exchange · SEBI · stamp + GST
    var cs = {}, ct = {}, trd = {}, cUnknown = false, anyTrader = false;
    keys.forEach(function (k) { cs[k] = 0; ct[k] = 0; });
    p.orders.forEach(function (g) {
      var x = chargesFor(g); if (!x) { cUnknown = true; return; }
      x.other = x.other + x.gst;
      var selfU = 0; g.lines.forEach(function (l) { if (l.trader_id === BOM.acct.investor_id) selfU += l.lots * g.lot_size; });
      if (selfU < g.units) anyTrader = true;
      keys.forEach(function (k) { var sh = Math.round(x[k] * selfU / g.units * 100) / 100; cs[k] += sh; ct[k] += x[k] - sh; });
      x.traders.forEach(function (t) { trd[t.id] = (trd[t.id] || 0) + t.amt; });
    });
    // Plain amounts (2 decimals, no ₹ — the heading says ₹)
    var n2 = function (v) { return (v == null || isNaN(v) || Math.abs(v) < 0.005) ? '-' : Math.abs(v).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ','); };
    var cv = function (v) { return cUnknown ? '<span class="bom-warn">?</span>' : n2(v); };
    var row3 = function (label, a, b, cls) { return '<div class="bom-c3' + (cls ? ' ' + cls : '') + '"><span>' + label + '</span><span>' + a + '</span><span>' + b + '</span></div>'; };
    var anyMcx = p.orders.some(function (g) { return g.exchange === 'MCX'; });
    var lbl = { brokerage: 'Brokerage', stt: anyMcx ? 'STT / CTT' : 'STT', other: '<span title="Exchange, SEBI, stamp duty and GST">Other charges</span>', total: 'Total' };
    document.getElementById('bomCharges').innerHTML =
      row3('Charges (est., ₹)', 'Self', 'Traders', 'hd') +
      (p.orders.length
        ? keys.map(function (k) { return row3(lbl[k], cv(cs[k]), anyTrader ? cv(ct[k]) : '-', k === 'total' ? 'tot' : ''); }).join('') +
          Object.keys(trd).map(function (id) { return row3(esc(invName(id)) + ' charges', '', cv(trd[id])); }).join('') +
          (cUnknown ? '<div class="bom-note bom-warn">price needed for a market row</div>' : '')
        : '<span class="bom-note">-</span>');

    placeBtn.disabled = !p.orders.length || p.problems.length > 0;
    if (BOM.tab === 'roll') { var rc = rollCount(); placeBtn.disabled = !rc || rolling; placeBtn.textContent = rc ? 'Roll ' + rc + (rc === 1 ? ' position' : ' positions') : 'Roll'; return; }
    placeBtn.textContent = p.orders.length ? 'Place ' + p.orders.length + (p.orders.length === 1 ? ' order' : ' orders') : 'Place';
  }

  // ---------------------------------------------------------------------------
  // Place: password after Place; Enter sends; Esc / Cancel goes back, rows kept
  // ---------------------------------------------------------------------------
  function openPassword() {
    if (document.getElementById('bomPlace').disabled) return;
    document.getElementById('bomPw').classList.add('show');
    var i = document.getElementById('bomPwInput'); i.value = ''; setTimeout(function () { i.focus(); }, 20);
  }
  function closePassword() { var pw = document.getElementById('bomPw'); if (pw) pw.classList.remove('show'); }
  function showMsg(t, bad) { var n = document.getElementById('bomFootNote'); if (n) { n.innerHTML = esc(t); n.className = 'bom-note' + (bad ? ' bom-err' : ''); } }

  var sending = false;
  async function send() {
    if (sending) return;
    var pw = document.getElementById('bomPwInput').value;
    if (!pw) { document.getElementById('bomPwInput').focus(); return; }
    if (BOM.tab === 'roll') return sendRoll(pw);
    var p = plan();
    if (!p.orders.length || p.problems.length) { closePassword(); return; }
    var rows = BOM.rows.filter(function (r) { return r.symbol && r.qty; }).map(function (r) {
      return { trader_id: r.trader_id, symbol: r.symbol, side: r.qty < 0 ? 'SELL' : 'BUY',
               lots: Math.abs(r.lot_size > 1 ? r.qty / r.lot_size : r.qty), price: r.price > 0 ? r.price : 0, tags: r.tags.slice() };
    });
    var ref = 'BOM-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    sending = true; document.getElementById('bomSend').disabled = true; showMsg('Sending…');
    try {
      var r = await fetch(window.SUPABASE_URL + '/functions/v1/wms-broker-order', {
        method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'place', confirm: true, password: pw, client_ref: ref, clicked_at: new Date().toISOString(),   // timing, Build Plan 3.8.30
          account: { investor_id: BOM.acct.investor_id, broker_id: BOM.acct.broker_id }, rows: rows, overnight: overnight() }) });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) {
        showMsg('Not sent: ' + (j.error || ('HTTP ' + r.status)), true);
        if (r.status === 401) { document.getElementById('bomPwInput').value = ''; document.getElementById('bomPwInput').focus(); }
        return;
      }
      closePassword();
      watchBooking(ref);
      var wasOv = overnight(); document.getElementById('bomOvernight').checked = false;   // never carried into the next send
      BOM.rows = []; addRow(); renderPanel();
      showMsg((wasOv ? 'Overnight orders sent: ' : 'Sent: ')  + (j.orders || []).length + ' broker order(s). Follow them in Today\'s orders.');
      setTab('today');
    } catch (e) { showMsg('Not sent: ' + e.message, true); }
    finally { sending = false; var b = document.getElementById('bomSend'); if (b) b.disabled = false; }
  }

  // After placing: watch until every line of this placement is booked (or voided), then refresh the
  // app's transactions ONCE, so the new rows show within seconds instead of on the app's 2-minute
  // check (owner, 09-Nov). Runs even if the modal is closed; gives up after ~3 minutes.
  function watchBooking(ref) {
    var tries = 0;
    var tick = async function () {
      tries++;
      try {
        var cmds = await fetch(window.SUPABASE_URL + '/rest/v1/wms_live_commands?select=id,broker_status,status&signal_ref=like.' +
          encodeURIComponent(ref + '-*'), { headers: wmsHeaders() }).then(function (x) { return x.json(); });
        if (Array.isArray(cmds) && cmds.length) {
          var lines = await fetch(window.SUPABASE_URL + '/rest/v1/at2_trade?select=status&entry_command_id=in.(' +
            cmds.map(function (c) { return c.id; }).join(',') + ')', { headers: wmsHeaders() }).then(function (x) { return x.json(); });
          var settled = Array.isArray(lines) && lines.length && lines.every(function (l) { return l.status === 'filled' || l.status === 'voided'; });
          if (settled) {
            if (typeof wmsTxnSyncNow === 'function' && await wmsTxnSyncNow() && typeof wmsRenderActiveModuleAfterTxn === 'function') wmsRenderActiveModuleAfterTxn();
            return;
          }
        }
      } catch (_) { /* try again */ }
      if (tries < 36) setTimeout(tick, 5000);
    };
    setTimeout(tick, 4000);
  }

  // ---------------------------------------------------------------------------
  // Rollover tab (Rollover Tab Plan v2 · Futures Rollover Rules v4) — 12-Nov-2026
  //   The list is worked out here from the app's loaded transactions (no server trip);
  //   bareSymbol / txnLots / rollPositions are the same logic as the server's bo_roll.ts
  //   and are run through the same cases by tests/broker-order-roll.test.mjs.
  //   Roll → password → the server's `roll` action, one call per contract (it re-checks
  //   everything, reads the broker, cancels resting orders, sends exit + entry together).
  // ---------------------------------------------------------------------------
  function bareSymbol(s) { return String(s || '').replace(/^[A-Z]+:/, '').replace(/-EQ$/, '').toUpperCase(); }
  function txnLots(t, c) {
    var q = Number(t.quantity) || 0;
    if (String(c.exchange).toUpperCase() === 'MCX') { var l = Math.abs(Number(t.lots) || 0); return q < 0 ? -l : q > 0 ? l : 0; }
    return c.lot_size > 0 ? q / c.lot_size : 0;
  }
  function rollPositions(txns, contracts, holderId, today) {
    var r6 = function (v) { return Math.round(v * 1e6) / 1e6; };
    var byBare = {};
    contracts.forEach(function (c) { if (String(c.instrument_type).toUpperCase() === 'FUTURES') byBare[bareSymbol(c.symbol)] = c; });
    var acc = {}, order = [];
    txns.forEach(function (t) {
      if (t.dont_display) return;
      var bare = bareSymbol(t.symbol), c = byBare[bare];
      if (!c || c.expiry_date < today) return;
      var trader = t.trader_id || holderId, src = t.source || 'hand';
      if (!acc[bare]) { acc[bare] = { traders: {}, torder: [] }; order.push(bare); }
      var a = acc[bare];
      if (!a.traders[trader]) { a.traders[trader] = { srcs: {}, sorder: [] }; a.torder.push(trader); }
      var tm = a.traders[trader];
      if (!(src in tm.srcs)) { tm.srcs[src] = 0; tm.sorder.push(src); }
      tm.srcs[src] = r6(tm.srcs[src] + txnLots(t, c));
    });
    var out = [];
    order.forEach(function (bare) {
      var c = byBare[bare], a = acc[bare], lines = [], net = 0;
      a.torder.forEach(function (trader) {
        var tm = a.traders[trader], tot = 0;
        tm.sorder.forEach(function (s) { tot += tm.srcs[s]; });
        tot = r6(tot);
        if (tot === 0) return;                                   // T5: nets to nothing for this trader
        tm.sorder.forEach(function (s) { if (tm.srcs[s] !== 0) lines.push({ trader_id: trader, source: s, lots: tm.srcs[s] }); });
        net = r6(net + tot);
      });
      if (net === 0 || !lines.length) return;
      lines.sort(function (x, y) { return (x.trader_id === holderId ? -1 : y.trader_id === holderId ? 1 : 0) || x.trader_id.localeCompare(y.trader_id) || x.source.localeCompare(y.source); });
      out.push({ symbol: c.symbol, bare: bare, exchange: String(c.exchange).toUpperCase(), lot_size: Number(c.lot_size), expiry_date: c.expiry_date,
                 underlying_symbol: c.underlying_symbol, net_lots: net, side: net > 0 ? 'LONG' : 'SHORT', lines: lines });
    });
    out.sort(function (x, y) { return x.expiry_date.localeCompare(y.expiry_date) || x.bare.localeCompare(y.bare); });
    return out;
  }
  function lineRollable(p, l) { return l.source === 'hand' && Number.isInteger(l.lots) && l.lots !== 0 && (l.lots > 0) === (p.side === 'LONG'); }
  function nextContractFor(held) {
    var later = (wmsRefData.securitiesNfo || []).filter(function (r) {
      return r.is_active !== false && r.underlying_symbol === held.underlying_symbol && String(r.instrument_type).toUpperCase() === 'FUTURES' &&
        Number(r.lot_size) > 0 && r.expiry_date > held.expiry_date;
    }).sort(function (a, b) { return a.expiry_date.localeCompare(b.expiry_date); });
    return later[0] && later[0].symbol !== held.symbol ? later[0] : null;
  }

  BOM.roll = { list: [], next: {}, tick: {}, broker: null, brokerBusy: false, progress: {}, tags: {}, loaded: false };
  var rollKey = function (p, l) { return p.bare + '|' + l.trader_id; };
  var istToday = function () { return new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10); };
  var shortExp = function (d) { var m = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec']; return d ? d.slice(8, 10) + '-' + m[Number(d.slice(5, 7)) - 1] : ''; };
  var lotsTxt = function (n) { return n < 0 ? '<span class="bom-short">(' + Math.abs(n) + ')</span>' : '<span class="bom-long">' + n + '</span>'; };
  // The app's shared price (refreshed on its own cadence) first, else this tab's own first read.
  var ltpOf = function (sym) { var v = (typeof wmsLivePrices !== 'undefined' && wmsLivePrices[bareSymbol(sym)]) || null; return wmsPxLive(v) ? v.lp : (BOM.ltp[sym] || 0); };   // live only

  async function loadRoll() {
    var box = document.getElementById('bomRollBody');
    if (!box) return;
    if (!BOM.acct) { BOM.roll.list = []; box.innerHTML = '<span class="bom-note">Pick a live account first.</span>'; renderPanel(); return; }
    var acct = BOM.acct, inv = acct.investor_id, brk = acct.broker_id;
    if (typeof wmsLoadSecuritiesNfo === 'function' && !wmsRefData.securitiesNfoReady) { box.innerHTML = '<span class="bom-note">Loading the contract list…</span>'; await wmsLoadSecuritiesNfo(); }
    var txns = (typeof trTransactions !== 'undefined' ? trTransactions : []).filter(function (t) { return t.investor_id === inv && t.broker_id === brk && /FUT$/.test(bareSymbol(t.symbol)); });
    var futs = (wmsRefData.securitiesNfo || []).filter(function (r) { return String(r.instrument_type).toUpperCase() === 'FUTURES'; });
    var bares = {}; txns.forEach(function (t) { bares[bareSymbol(t.symbol)] = 1; });
    var contracts = futs.filter(function (r) { return bares[bareSymbol(r.symbol)]; });
    // Which order placed each trade (MS007 / Scalp / by hand): two small reads for this account's futures.
    var srcOf = {};
    try {
      var ids = txns.map(function (t) { return t.id; });
      var link = [];
      for (var i = 0; i < ids.length; i += 150) {
        var part = await fetch(window.SUPABASE_URL + '/rest/v1/transactions?select=id,live_command_id&live_command_id=not.is.null&id=in.(' + ids.slice(i, i + 150).join(',') + ')', { headers: wmsHeaders() }).then(function (x) { return x.json(); });
        if (Array.isArray(part)) link = link.concat(part);
      }
      var cmdIds = link.map(function (l) { return l.live_command_id; }).filter(function (v, k, a) { return a.indexOf(v) === k; });
      var cmdSrc = {};
      for (var j = 0; j < cmdIds.length; j += 150) {
        var cs = await fetch(window.SUPABASE_URL + '/rest/v1/wms_live_commands?select=id,signal_source&id=in.(' + cmdIds.slice(j, j + 150).join(',') + ')', { headers: wmsHeaders() }).then(function (x) { return x.json(); });
        (Array.isArray(cs) ? cs : []).forEach(function (c) { var s = String(c.signal_source || '').toLowerCase(); cmdSrc[c.id] = s === 'ms007' ? 'MS007' : s === 'scalp' ? 'SCALP' : 'hand'; });
      }
      link.forEach(function (l) { srcOf[l.id] = cmdSrc[l.live_command_id] || 'hand'; });
    } catch (e) { box.innerHTML = '<span class="bom-err">Could not read where the trades came from: ' + esc(e.message) + '</span>'; return; }
    if (BOM.acct !== acct) return;
    var rtx = txns.map(function (t) { return Object.assign({}, t, { source: srcOf[t.id] || 'hand' }); });
    BOM.roll.list = rollPositions(rtx, contracts, inv, istToday());
    BOM.roll.next = {}; BOM.roll.tags = {};
    BOM.roll.list.forEach(function (p) {
      BOM.roll.next[p.bare] = nextContractFor(p);
      p.lines.forEach(function (l) {
        if (l.source !== 'hand') return;
        var tg = {};
        rtx.forEach(function (t) {
          if (bareSymbol(t.symbol) !== p.bare || (t.trader_id || inv) !== l.trader_id || t.source !== 'hand' || t.dont_display) return;
          if ((p.side === 'LONG') !== (Number(t.quantity) > 0)) return;
          (t.tags || []).forEach(function (x) { if (x && x !== 'blank') tg[x] = 1; });
        });
        BOM.roll.tags[rollKey(p, l)] = Object.keys(tg);
      });
    });
    // Keep only ticks that still apply.
    var keep = {};
    BOM.roll.list.forEach(function (p) { p.lines.forEach(function (l) { var k = rollKey(p, l); if (BOM.roll.tick[k] && lineRollable(p, l) && BOM.roll.next[p.bare]) keep[k] = true; }); });
    BOM.roll.tick = keep;
    // Ticks asked for by a row click (Trade From Rows): only lines that can be rolled here.
    (BOM.roll.pending || []).forEach(function (w) {
      BOM.roll.list.forEach(function (p) {
        if (p.bare !== bareSymbol(w.bare) || !BOM.roll.next[p.bare]) return;
        p.lines.forEach(function (l) { if (lineRollable(p, l) && (!w.trader_ids || w.trader_ids.indexOf(l.trader_id) >= 0)) BOM.roll.tick[rollKey(p, l)] = true; });
      });
    });
    BOM.roll.pending = null;
    BOM.roll.loaded = true;
    renderRoll();
    rollPrices();
    loadBrokerPositions();
  }

  // The Fyers position book for the dots (read-only, no password).
  async function loadBrokerPositions() {
    if (!BOM.acct) return;
    var acct = BOM.acct;
    BOM.roll.brokerBusy = true; renderRoll();
    var res;
    try {
      var r = await fetch(window.SUPABASE_URL + '/functions/v1/wms-broker-order', { method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'positions', investor_id: acct.investor_id, broker_id: acct.broker_id }) });
      var j = await r.json().catch(function () { return {}; });
      if (!j.ok) res = { error: j.error || ('HTTP ' + r.status) };
      else { res = { at: j.as_of, net: {} }; (j.positions || []).forEach(function (x) { res.net[bareSymbol(x.symbol)] = x.net_lots; }); }
    } catch (e) { res = { error: e.message }; }
    if (BOM.acct !== acct) return;
    BOM.roll.broker = res; BOM.roll.brokerBusy = false; renderRoll();
  }

  // Prices: the app's own refresh (every 5 s in market hours, 2 min in the MCX evening) picks up the
  // tab's contracts while it is open; one quote read now so the prices show at once.
  function rollSymbols() {
    var out = [];
    BOM.roll.list.forEach(function (p) { out.push(p.symbol); var n = BOM.roll.next[p.bare]; if (n) out.push(n.symbol); });
    return out;
  }
  if (typeof wmsRegisterRefreshSymbolProvider === 'function') {
    wmsRegisterRefreshSymbolProvider('broker_order_rollover', function () {
      var ov = document.getElementById('bomOverlay');
      if (BOM.tab !== 'roll' || !ov || !ov.classList.contains('show')) return [];
      return rollSymbols().map(function (s) { return { fyersKey: s, cacheKey: bareSymbol(s) }; });
    });
  }
  (function hookRefresh() {
    var orig = window.wmsRefreshRender;
    if (typeof orig !== 'function' || orig._bomRoll) return;
    var wrapped = function () { var out = orig.apply(this, arguments); try { if (BOM.tab === 'roll') { rollLtpCells(); renderPanel(); } } catch (_) {} return out; };
    wrapped._bomRoll = true;
    window.wmsRefreshRender = wrapped;
  })();
  async function rollPrices() {
    var syms = rollSymbols();
    if (typeof wmsBuildRefreshSymbols === 'function') wmsBuildRefreshSymbols();
    if (typeof wmsStartRefreshTimer === 'function' && typeof wmsIsRefreshWindow === 'function' && wmsIsRefreshWindow() && window.fyersToken) wmsStartRefreshTimer();
    if (!syms.length || !window.fyersCall) return;
    try {
      var d = await window.fyersCall({ action: 'quotes', symbols: syms });
      ((d && d.d) || []).forEach(function (it) {
        if (it && it.v && it.v.lp > 0) BOM.ltp[it.n || it.v.symbol] = it.v.lp;
      });
      rollLtpCells(); renderPanel();
    } catch (_) { /* prices show "-" until the app's refresh fills them */ }
  }
  function rollLtpCells() {
    BOM.roll.list.forEach(function (p) {
      var a = document.getElementById('bomRollLtp_' + p.bare), b = document.getElementById('bomRollNewLtp_' + p.bare), n = BOM.roll.next[p.bare];
      var cur = ltpOf(p.symbol);
      if (a) a.textContent = cur ? price2(cur) : '-';
      if (b && n) {
        var nw = ltpOf(n.symbol), diff = nw && cur ? nw - cur : null;
        b.innerHTML = (nw ? price2(nw) : '-') + (diff != null ? ' <span class="' + (diff >= 0 ? 'bom-long' : 'bom-short') + '">(' + (diff >= 0 ? '+' : '−') + price2(Math.abs(diff)) + ')</span>' : '');
      }
    });
  }

  function rollTicked(p) { return p.lines.filter(function (l) { return BOM.roll.tick[rollKey(p, l)]; }); }
  function renderRoll() {
    var box = document.getElementById('bomRollBody');
    if (!box || BOM.tab !== 'roll') return;
    if (!BOM.acct) { box.innerHTML = '<span class="bom-note">Pick a live account first.</span>'; return; }
    var L = BOM.roll.list, br = BOM.roll.broker;
    if (!BOM.roll.loaded) { box.innerHTML = '<span class="bom-note">Reading the open futures…</span>'; return; }
    var head = '<div class="bom-lbl bom-lbl-row"><span>Open futures in this account</span><span class="bom-at">' +
      (BOM.roll.brokerBusy ? 'reading Fyers positions…' : br && br.error ? '<span class="bom-err" title="' + esc(br.error) + '">Fyers positions: could not read</span>'
        : br && br.at ? 'Fyers positions ' + (typeof wmsLoginStamp === 'function' ? wmsLoginStamp(br.at) : br.at) : '') + '</span></div>';
    if (!L.length) { box.innerHTML = head + '<span class="bom-note">No open futures positions at this account.</span>'; renderPanel(); return; }
    var soon = new Date(Date.now() + 330 * 60000 + 7 * 864e5).toISOString().slice(0, 10);
    var rows = L.map(function (p) {
      var n = BOM.roll.next[p.bare], ticked = rollTicked(p), rollable = p.lines.filter(function (l) { return lineRollable(p, l); });
      var all = n && rollable.length && ticked.length === rollable.length, part = ticked.length && !all;
      var tickedLots = ticked.reduce(function (s, l) { return s + l.lots; }, 0);
      var bl = br && br.net ? (br.net[p.bare] || 0) : null;
      var dot = bl == null ? '<span class="bom-dot" title="Fyers position not read">○</span>'
        : '<span class="bom-dot ' + (bl === p.net_lots ? 'ok' : 'bad') + '" title="Fyers: ' + bl + ' lot(s) · WMS: ' + p.net_lots + ' lot(s)">●</span>';
      var pr = BOM.roll.progress[p.bare];
      var traders = p.lines.map(function (l) {
        var k = rollKey(p, l), can = n && lineRollable(p, l), tg = BOM.roll.tags[k] || [];
        var why = !n ? 'no next contract' : l.source !== 'hand' ? 'opened by ' + l.source + ' — roll it in the engine' : !lineRollable(p, l) ? 'not whole lots / opposite side' : '';
        return '<label class="bom-rtr' + (can ? '' : ' off') + '" title="' + esc(why) + '"><input type="checkbox" class="bom-rtk" data-k="' + esc(k) + '"' + (BOM.roll.tick[k] ? ' checked' : '') + (can ? '' : ' disabled') + '> ' +
          esc(invName(l.trader_id)) + ' ' + lotsTxt(l.lots) + (l.source !== 'hand' ? ' <span class="bom-badge">' + esc(l.source) + '</span>' : '') +
          (tg.length ? ' <span class="bom-tg">' + tg.map(esc).join(' · ') + '</span>' : '') + '</label>';
      }).join('');
      return '<tr class="' + (p.expiry_date <= soon ? 'soon' : '') + '">' +
        '<td data-label="Roll"><input type="checkbox" class="bom-rrow" data-b="' + esc(p.bare) + '"' + (all ? ' checked' : '') + (n && rollable.length ? '' : ' disabled') + '>' + (part ? '<div class="bom-sub">part</div>' : '') + '</td>' +
        '<td data-label="Contract held"><b>' + esc(p.bare) + '</b> <span class="bom-sub">' + shortExp(p.expiry_date) + (p.exchange === 'MCX' ? ' · MCX' : '') + '</span>' +
          '<div class="bom-sub" id="bomRollLtp_' + esc(p.bare) + '">-</div></td>' +
        '<td data-label="Traders">' + traders + '</td>' +
        '<td data-label="Rolling" class="num bom-rcol">' + dot + ' ' + (ticked.length ? lotsTxt(tickedLots) : '<span class="bom-note">–</span>') +
          '<div class="bom-sub">of ' + lotsTxt(p.net_lots) + (bl != null && bl !== p.net_lots ? ' · Fyers ' + bl : '') + '</div></td>' +
        '<td data-label="Rolls into" class="bom-ncol">' + (n ? '<b>' + esc(bareSymbol(n.symbol)) + '</b> <span class="bom-sub">' + shortExp(n.expiry_date) + '</span><div class="bom-sub" id="bomRollNewLtp_' + esc(p.bare) + '">-</div>'
          : '<span class="bom-err">no next contract in the master</span>') + '</td>' +
        '<td data-label="Lot size" class="num">' + p.lot_size + ' → ' + (n ? n.lot_size : '?') + (p.exchange === 'MCX' ? '<div class="bom-sub">lots</div>' : '') + '</td>' +
        '</tr>' + (pr ? '<tr class="bom-rpr"><td></td><td colspan="5"><span class="' + (pr.cls || 'bom-note') + '">' + pr.html + '</span></td></tr>' : '');
    }).join('');
    box.innerHTML = head + '<div class="bom-rwrap"><table class="bom-t bom-rt"><thead><tr><th style="width:34px"></th><th>Contract held · LTP</th><th>Traders (lots)</th>' +
      '<th class="bom-rcol" style="width:110px;text-align:right">Rolling</th><th class="bom-ncol">Rolls into · LTP (New − Curr)</th><th style="width:84px">Lot size</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<div class="bom-note" style="margin-top:6px">● green = Fyers holds the same lots as WMS, red = different (the roll checks the broker again). ' +
      '<span class="bom-long">Green</span> = long, <span class="bom-short">(red)</span> = short. Lines opened by an engine roll in the engine.</div>';
    box.querySelectorAll('.bom-rtk').forEach(function (c) { c.addEventListener('change', function () { if (c.checked) BOM.roll.tick[c.dataset.k] = true; else delete BOM.roll.tick[c.dataset.k]; renderRoll(); }); });
    box.querySelectorAll('.bom-rrow').forEach(function (c) {
      c.addEventListener('change', function () {
        var p = BOM.roll.list.find(function (x) { return x.bare === c.dataset.b; }); if (!p) return;
        p.lines.forEach(function (l) { if (lineRollable(p, l)) { if (c.checked) BOM.roll.tick[rollKey(p, l)] = true; else delete BOM.roll.tick[rollKey(p, l)]; } });
        renderRoll();
      });
    });
    rollLtpCells();
    renderPanel();
  }

  // The legs as the panel's orders (same shape as plan()): exit = opposite side on the old contract,
  // entry = same side on the new one, same lots per trader (decision 2).
  function rollOrders() {
    var orders = [], problems = [];
    BOM.roll.list.forEach(function (p) {
      var t = rollTicked(p), n = BOM.roll.next[p.bare];
      if (!t.length || !n) return;
      var lots = t.reduce(function (s, l) { return s + Math.abs(l.lots); }, 0);
      var mk = function (sym, side, lotSize, sec) {
        var g = { key: sym + '|' + side, symbol: sym, display: bareSymbol(sym), side: side, price: 0, lot_size: Number(lotSize), exchange: p.exchange,
                  security_id: sec ? sec.id : null, security_type: 'NFO', asset_class: 'FUTURES', lots: lots,
                  lines: t.map(function (l) { return { trader_id: l.trader_id, lots: Math.abs(l.lots) }; }), roll: p.bare };
        g.units = g.lots * g.lot_size; g.brokerQty = g.exchange === 'MCX' ? g.lots : g.units; g.estPrice = ltpOf(sym);
        return g;
      };
      var held = (wmsRefData.securitiesNfo || []).find(function (r) { return r.symbol === p.symbol; });
      orders.push(mk(p.symbol, p.side === 'LONG' ? 'SELL' : 'BUY', p.lot_size, held));
      orders.push(mk(n.symbol, p.side === 'LONG' ? 'BUY' : 'SELL', n.lot_size, n));
    });
    return { orders: orders, problems: problems };
  }
  function rollCount() { return BOM.roll.list.filter(function (p) { return rollTicked(p).length && BOM.roll.next[p.bare]; }).length; }

  var rolling = false;
  async function sendRoll(pw) {
    if (rolling) return;
    var todo = BOM.roll.list.filter(function (p) { return rollTicked(p).length && BOM.roll.next[p.bare]; });
    if (!todo.length) { closePassword(); return; }
    rolling = true; document.getElementById('bomSend').disabled = true; showMsg('Rolling…');
    var acct = BOM.acct, sent = 0, stopped = 0;
    try {
      for (var i = 0; i < todo.length; i++) {
        var p = todo[i], lines = rollTicked(p).map(function (l) { return { trader_id: l.trader_id, lots: Math.abs(l.lots) }; });
        var ref = 'BOM-R' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
        BOM.roll.progress[p.bare] = { html: 'checking the broker…', cls: 'bom-note' }; renderRoll();
        var j, status = 0;
        try {
          var r = await fetch(window.SUPABASE_URL + '/functions/v1/wms-broker-order', { method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ action: 'roll', confirm: true, password: pw, client_ref: ref, account: { investor_id: acct.investor_id, broker_id: acct.broker_id },
              position: { symbol: p.symbol, lines: lines } }) });
          status = r.status; j = await r.json().catch(function () { return {}; });
        } catch (e) { j = { ok: false, error: e.message }; }
        if (status === 401) {
          delete BOM.roll.progress[p.bare]; renderRoll();
          showMsg('Not sent: ' + (j.error || 'wrong order password'), true);
          document.getElementById('bomPwInput').value = ''; document.getElementById('bomPwInput').focus();
          return;
        }
        if (!j.ok) { stopped++; BOM.roll.progress[p.bare] = { html: '✕ Stopped: ' + esc(j.error || 'failed') + ' — nothing sent' + (j.stage ? ' (alert emailed)' : ''), cls: 'bom-err' }; renderRoll(); continue; }
        sent++;
        BOM.roll.progress[p.bare] = { html: (j.cancelled ? 'resting order(s) cancelled ✓ → ' : '') + 'exit + entry sent (' + esc(bareSymbol(j.from)) + ' → ' + esc(bareSymbol(j.to)) + ', ' + j.lots + ' lot' + (j.lots === 1 ? '' : 's') + ')…', cls: 'bom-note' };
        p.lines.forEach(function (l) { delete BOM.roll.tick[rollKey(p, l)]; });
        renderRoll();
        watchBooking(ref);
      }
      closePassword();
      // Sent → follow the orders in Today's orders (owner, 12-Nov). If any roll was stopped, stay here so
      // its red reason stays on screen (it is also emailed); the sent ones are in Today's orders.
      if (sent && !stopped) { setTab('today'); return; }
      showMsg(sent ? 'Sent ' + sent + ' roll(s), ' + stopped + ' stopped (reason on the row, also emailed). Follow the sent ones in Today\'s orders.' : 'Nothing sent.', true);
    } finally { rolling = false; var b = document.getElementById('bomSend'); if (b) b.disabled = false; }
  }


  // ---------------------------------------------------------------------------
  // Trade from rows (Trade From Rows Plan v2, 12-Nov-2026)
  //   bomOpenWith(spec) opens the modal filled in from a screen row; window.bomRowActions
  //   is the shared hover strip (B / S / R) the F&O Positions, Watchlist and Portfolio
  //   screens use. The click only pre-fills: everything after it is the modal as today.
  //   Lean (owner, 12-Nov): one strip element per screen, moved onto the hovered row;
  //   availability is worked out on hover from data already in the page — no server call.
  // ---------------------------------------------------------------------------
  function liveRow(inv, brk) {
    var rows = window.__wmsLoginRows || [];
    return rows.find(function (r) { return r.investor_id === inv && r.broker_id === brk; }) || null;
  }
  // Can this account place from the modal? { ok, why }
  function accountState(inv, brk) {
    var r = liveRow(inv, brk), code = r ? r.broker_code : brkCode(brk);
    if (PLACE_BROKERS.indexOf(String(code).toUpperCase()) < 0) return { ok: false, why: (code || 'This broker') + ' orders come later' };
    if (!r || r.logged_in_today !== true) return { ok: false, why: (invName(inv) + ' › ' + (String(code).toUpperCase() === 'MOSL' ? 'MOSL' : 'Fyers') + ' is not logged in today') };
    return { ok: true, why: '' };
  }
  function liveFyersFor(inv) {
    return (window.__wmsLoginRows || []).find(function (r) { return r.investor_id === inv && r.broker_code === 'FYERS' && r.logged_in_today === true; }) || null;
  }
  function nfoByBare(bare) {
    var b = bareSymbol(bare);
    return (wmsRefData.securitiesNfo || []).find(function (x) { return bareSymbol(x.symbol) === b; }) || null;
  }
  // The broker symbol a stock is ordered with: NSE when it has one, else BSE (BSE enabled 12-Nov-2026).
  function tradeSymbolOf(c) {
    var fy = c && c.broker_tokens && c.broker_tokens.fyers;
    if (fy && fy.nse_symbol) return { symbol: fy.nse_symbol, exchange: 'NSE', display: c.nse_symbol || c.symbol };
    if (fy && fy.bse_symbol) return { symbol: fy.bse_symbol, exchange: 'BSE', display: (c.bse_symbol || c.symbol) + ' (BSE)' };
    return null;
  }

  // Fill one modal row from a symbol / security id. Returns '' or the reason it could not.
  function fillRowSymbol(r, o) {
    var sec = null;
    if (o.security_id && wmsRefData.securitiesCmMap && wmsRefData.securitiesCmMap[o.security_id] && !o.nfo) sec = { cm: wmsRefData.securitiesCmMap[o.security_id] };
    if (!sec) { var n = nfoByBare(o.symbol || ''); if (n) sec = { nfo: n }; }
    if (!sec && o.security_id && wmsRefData.securitiesCmMap && wmsRefData.securitiesCmMap[o.security_id]) sec = { cm: wmsRefData.securitiesCmMap[o.security_id] };
    if (!sec) return bareSymbol(o.symbol || '') + ' is not in the contract list yet — open it once in Add Trade or the Watchlist, then pick it here';
    if (sec.cm) {
      var c = sec.cm, ts = tradeSymbolOf(c);
      if (!ts) return c.symbol + ' has no NSE or BSE trading symbol — it cannot be ordered here';
      Object.assign(r, { symbol: ts.symbol, display: ts.display, security_id: c.id, security_type: c.security_type || 'EQUITY',
                         asset_class: c.asset_class || null, exchange: ts.exchange, lot_size: Number(c.lot_size) > 1 ? Number(c.lot_size) : 1 });   // master lot size, as Add Trade
    } else {
      var s = sec.nfo;
      Object.assign(r, { symbol: s.symbol, display: s.symbol, security_id: s.id, security_type: 'NFO',
                         asset_class: isOption(s.symbol) ? 'OPTIONS' : 'FUTURES', exchange: s.exchange || 'NSE', lot_size: s.lot_size || 1 });
    }
    return '';
  }

  // spec: { tab:'new'|'roll', investor_id?, broker_id?, rows:[{trader_id, symbol, security_id?, side:'BUY'|'SELL', lots?}],
  //         roll:[{bare, trader_ids|null}], notes:[string] }
  async function bomOpenWith(spec) {
    ensureShell();
    if (window.wmsRefData && !wmsRefData.ready && typeof wmsLoadRefData === 'function') await wmsLoadRefData();
    if (!wmsRefData.securitiesNfoReady && typeof wmsLoadSecuritiesNfo === 'function') await wmsLoadSecuritiesNfo();
    if (!wmsRefData.securitiesCmReady && typeof wmsLoadSecuritiesCm === 'function') { try { await wmsLoadSecuritiesCm(0, { all: true }); } catch (_) {} }
    document.getElementById('bomOverlay').classList.add('show');
    document.getElementById('bomUnit').textContent = '(' + unitDesc() + ')';
    BOM.tab = 'new';                                   // pick the account first, without reloading the Rollover list
    await loadAccounts();
    var notes = (spec.notes || []).slice();
    if (spec.investor_id && spec.broker_id) {
      var st = accountState(spec.investor_id, spec.broker_id);
      if (st.ok) selectAccount(spec.investor_id, spec.broker_id, true);
      else notes.unshift(st.why + ' — pick a live account');
    }
    if (spec.tab === 'roll') {
      BOM.roll.pending = spec.roll || [];
      setTab('roll');
      if (notes.length) showMsg(notes.join(' · '), true);
      return;
    }
    var hadRows = BOM.rows.some(function (r) { return r.symbol || r.qty; });
    BOM.rows = [];
    (spec.rows || []).forEach(function (o) {
      var r = newRow();
      var trader = o.trader_id || (BOM.acct ? BOM.acct.investor_id : null);
      if (trader && BOM.traders.some(function (t) { return t.id === trader; })) r.trader_id = trader;
      else if (trader && BOM.acct && trader !== BOM.acct.investor_id) notes.push(invName(trader) + ' has no account at this broker — row set to ' + invName(BOM.acct.investor_id));
      var why = fillRowSymbol(r, o);
      if (why) { notes.push(why); return; }
      r.forceSide = o.side === 'SELL' ? 'SELL' : 'BUY';
      if (o.lots > 0 && Number.isInteger(o.lots)) {
        r.lots = o.lots * (r.forceSide === 'SELL' ? -1 : 1);
        r.qty = r.lot_size > 1 ? r.lots * r.lot_size : r.lots;
      }
      BOM.rows.push(r);
    });
    if (!BOM.rows.length) BOM.rows.push(newRow());
    setTab('new');
    renderRows();
    BOM.rows.forEach(function (r) { if (r.symbol) { autoTags(r); fetchLtp(r.symbol); } });
    renderPanel();
    if (hadRows) notes.unshift('Earlier unsent rows were cleared');
    showMsg(notes.length ? notes.join(' · ') : 'Filled in from your click — check and Place.', notes.length > (hadRows ? 1 : 0));
    var target = BOM.rows.find(function (r) { return r.symbol && !r.qty; }) || BOM.rows[0];
    setTimeout(function () {
      var el = document.querySelector((target.lot_size > 1 ? '.bom-lots' : '.bom-qty') + '[data-rid="' + target.id + '"]');
      if (el) el.focus();
    }, 40);
  }
  window.bomOpenWith = bomOpenWith;

  // The shared hover strip. attach(root, rowSelector, describe) — describe(rowEl) returns null (no icons)
  // or { anchor: element to sit in, b:{ok,why,run}, s:{...}, r:{...}|null }.
  var RA_STYLE = [
    '.bom-ra{position:absolute;right:4px;top:50%;transform:translateY(-50%);display:inline-flex;gap:4px;z-index:5;padding-left:12px;',
    'background:linear-gradient(to right,rgba(255,255,255,0),var(--bom-ra-bg,#fff) 10px)}',
    '.bom-ra span{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;',
    'font:700 11px/1 system-ui,-apple-system,sans-serif;color:#fff;cursor:pointer;user-select:none}',
    '.bom-ra .b{background:#059669}.bom-ra .s{background:#dc2626}.bom-ra .r{background:#7c3aed}',
    '.bom-ra .off{background:#e2e8f0;color:#a0aec0;cursor:not-allowed}',
    '.bom-ra-host{position:relative}'
  ].join('');
  function raStyle() { if (document.getElementById('bom-ra-style')) return; var st = document.createElement('style'); st.id = 'bom-ra-style'; st.textContent = RA_STYLE; document.head.appendChild(st); }
  window.bomRowActions = {
    tradeSymbol: tradeSymbolOf,
    accountState: accountState,
    liveFyersFor: liveFyersFor,
    nfoByBare: nfoByBare,
    bareSymbol: bareSymbol,
    nextContract: function (sym) { var h = nfoByBare(sym); return h ? nextContractFor(h) : null; },
    lastAccount: function () { return BOM.acct ? { investor_id: BOM.acct.investor_id, broker_id: BOM.acct.broker_id } : null; },
    // attach(root, rowSelector, describe) → { refresh() }. Rows carry data-ra-key so the strip can be put
    // back on the same row after the screen redraws (F&O / Portfolio redraw on every price refresh).
    attach: function (root, rowSelector, describe) {
      if (!root || window.WMS_PHONE) return { refresh: function () {} };   // desktop only (phone: a tap strip later)
      if (root._bomRA) return root._bomRA;
      raStyle();
      var strip = document.createElement('div'); strip.className = 'bom-ra';
      var cur = null, overRoot = false;
      var hide = function () { if (strip.parentNode) strip.parentNode.removeChild(strip); cur = null; };
      var icon = function (cls, label, a) {
        if (!a) return '';
        return '<span class="' + (a.ok ? cls : 'off') + '" data-a="' + cls + '" title="' + esc(label + (a.ok ? (a.tip ? ' — ' + a.tip : '') : ' — ' + a.why)) + '">' + cls.toUpperCase() + '</span>';
      };
      var show = function (row) {
        var d = null; try { d = describe(row); } catch (err) { console.warn('row actions:', err); d = null; }
        if (!d) { hide(); return; }
        cur = { row: row, d: d, key: row.getAttribute('data-ra-key') };
        strip.innerHTML = icon('b', 'Buy', d.b) + icon('s', 'Sell', d.s) + icon('r', 'Rollover', d.r);
        var host = d.anchor || row.firstElementChild;
        host.classList.add('bom-ra-host');
        try { var bg = getComputedStyle(row).backgroundColor; strip.style.setProperty('--bom-ra-bg', bg && bg !== 'rgba(0, 0, 0, 0)' ? bg : '#fff'); } catch (_) {}
        host.appendChild(strip);
      };
      root.addEventListener('mouseover', function (e) {
        overRoot = true;
        if (e.target.closest('.bom-ra')) return;
        var row = e.target.closest(rowSelector);
        if (!row || !root.contains(row)) { hide(); return; }
        if (cur && cur.row === row && strip.parentNode) return;
        show(row);
      });
      root.addEventListener('mouseleave', function () { overRoot = false; hide(); });
      strip.addEventListener('click', function (e) {
        e.stopPropagation(); e.preventDefault();
        var el = e.target.closest('span[data-a]'); if (!el || !cur) return;
        var a = cur.d[el.dataset.a]; if (!a || !a.ok || typeof a.run !== 'function') return;
        hide(); a.run();
      });
      strip.addEventListener('mousedown', function (e) { e.stopPropagation(); });
      var ctl = { refresh: function () {
        if (!cur || !overRoot || !cur.key) return;
        if (strip.parentNode && root.contains(strip)) return;
        var row = null;
        try { row = root.querySelector(rowSelector + '[data-ra-key="' + (window.CSS && CSS.escape ? CSS.escape(cur.key) : cur.key) + '"]'); } catch (_) {}
        if (row) show(row); else hide();
      } };
      root._bomRA = ctl;
      return ctl;
    }
  };

  // ---------------------------------------------------------------------------
  // GTT (test) — DEV SITE ONLY (owner, 26-Nov-2026: does Fyers accept a GTT on MCX through the API?)
  // One GTT, placed by the owner with the order password, sent by the order server from the Droplet
  // (wms-broker-order `gtt_test` → order queue → wms-live `gtt_place`). The server refuses a trigger
  // within 10% of the price, so the test GTT cannot trigger. `gtt_book` reads Fyers' GTT book.
  // ---------------------------------------------------------------------------
  // ── MOSL (test) — dev site only (owner, 27-Nov-2026 · MOSL Order Build Plan v2 §5) ────────────────
  // Sends ONE test request at a time to wms-broker-order (action mosl_test), which signs it and wakes the
  // MOSL relay on the Droplet. Veins › MOSL, front-month GOLDPETAL, 1 lot; far from the market unless
  // "Allow fill" is ticked (second click). Nothing is booked in WMS — this tests MOSL's API itself.
  function moslRender() {
    var box = document.getElementById('bomMosl'); if (!box) return;
    var $ = function (id) { return document.getElementById(id); };
    var inp = function (id, w, ph) { return '<input id="' + id + '" class="r" style="width:' + w + 'px" placeholder="' + (ph || '') + '">'; };
    var btn = function (id, t, title) { return '<button class="bom-btn" id="' + id + '" title="' + esc(title || '') + '">' + t + '</button>'; };
    var row = function (label, html) { return '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:8px"><span style="width:110px;font-weight:600">' + label + '</span>' + html + '</div>'; };
    box.innerHTML =
      '<div class="bom-note" style="margin-bottom:6px">Test only (dev site): MOSL API tests on <b>Veins › MOSL</b>, <b>GOLDPETAL</b> (the next contract if the current one expires within 7 days), 1 lot. ' +
        'Nothing is booked in WMS. Every order is placed where it cannot fill, unless “Allow fill” is ticked. Blank price = a far default.</div>' +
      row('Read', btn('bomMsStatus', 'Status (orders, positions, margin)') + btn('bomMsScrip', 'Contract codes') + btn('bomMsLast', 'Read last result')) +
      row('Place', '<select id="bomMsSide"><option>BUY</option><option>SELL</option></select><select id="bomMsType"><option value="LIMIT">Limit</option><option value="STOPLOSS">Stop-limit</option></select>' +
        'Price ' + inp('bomMsPx', 90, 'far') + ' Trigger ' + inp('bomMsTrg', 90, 'far') +
        '<select id="bomMsDur"><option>DAY</option><option>IOC</option><option>GTC</option><option>GTD</option></select>' + inp('bomMsGtd', 110, 'GTD dd-Mmm-yyyy') +
        '<label><input type="checkbox" id="bomMsAmo"> After-market (AMO)</label>' + btn('bomMsPlace', 'Place')) +
      row('Carry-over', btn('bomMsCarry', 'Carry-over set (5 orders)', 'GTC + GTD, limit + stop-limit, plus a DAY control — all far; leave them overnight and read Status tomorrow') +
        btn('bomMsCarryAmo', 'Carry-over set as AMO', 'The same five, sent with the after-market flag (use outside market hours)')) +
      row('Change', 'Order id ' + inp('bomMsUid', 170, 'click an id below') + ' New price ' + inp('bomMsNPx', 90) + ' New trigger ' + inp('bomMsNTrg', 90) +
        btn('bomMsMod', 'Modify') + btn('bomMsMod30', 'Modify ×30', 'How many changes MOSL allows on one order') + btn('bomMsCan', 'Cancel') + btn('bomMsCanAll', 'Cancel all test orders')) +
      row('Checks', btn('bomMsBurst', 'Rate burst (11)', '11 far orders in one second, then cancelled') + btn('bomMsBand', 'Band test', 'Limits beyond the day\'s price band') +
        btn('bomMsPassed', 'Passed stop', 'A stop whose trigger is already passed (unfillable limit)') + btn('bomMsFeedMod', 'Feed modify', 'Modify using the live feed\'s last-changed time, no read') +
        ' Feed minutes ' + inp('bomMsMin', 50, '5') + '<label><input type="checkbox" id="bomMsRecon"> drop &amp; reconnect halfway</label>' + btn('bomMsFeed', 'Feed watch')) +
      row('Real fills', '<label style="color:#b91c1c"><input type="checkbox" id="bomMsAllow"> Allow fill (a REAL 1-lot trade)</label>' +
        btn('bomMsRT', 'Round trip', 'Buy 1 → stop-limit → trail ×3 → cancel → sell 1') + btn('bomMsChase', 'Chase', 'Buy 1 → stop-limit 2 ticks below → when triggered and not filled, move its limit until filled') +
        btn('bomMsPair', 'Pair', 'Buy 1 → stop-loss + take-profit both resting → when one fills, cancel the other') + ' Seconds ' + inp('bomMsSec', 50, '180')) +
      '<div style="margin-top:10px;display:flex;gap:8px;align-items:center">Order password: <input type="password" id="bomMsPw" autocomplete="off"></div>' +
      '<div id="bomMsView" style="margin-top:12px;max-height:52vh;overflow:auto"></div>';
    var view = $('bomMsView'), lastReq = null, armed = false;
    var api = async function (body) {
      var r = await fetch(window.SUPABASE_URL + '/functions/v1/wms-broker-order', { method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
      return await r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; });
    };
    var tbl = function (title, rows, cols) {
      if (!rows || !rows.length) return '';
      return '<div style="font-weight:600;margin:10px 0 4px">' + esc(title) + ' (' + rows.length + ')</div><table class="bom-t" style="font-size:12px"><thead><tr>' +
        cols.map(function (c) { return '<th>' + esc(c[0]) + '</th>'; }).join('') + '</tr></thead><tbody>' +
        rows.map(function (o) { return '<tr>' + cols.map(function (c) { var v = o[c[1]]; v = v == null ? '' : (typeof v === 'object' ? JSON.stringify(v) : v);
          return '<td>' + (c[1] === 'uniqueorderid' && v ? '<a href="#" data-ms-uid="' + esc(v) + '">' + esc(v) + '</a>' : esc(v)) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>';
    };
    var show = function (j) {
      if (!j) return;
      var run = j.run, rep = (run && run.report) || {};
      var good = j.ok && (!run || run.ok);
      var headTxt = !j.ok ? (j.error || 'failed') : !j.done ? (j.note || 'still running') : (run.ok ? 'Done — ' : 'Finished with a problem — ') + (rep.action || '') + (rep.error ? ': ' + rep.error : '') + (rep.position_left_open ? ' ⚠ A LOT MAY STILL BE OPEN — check Status' : '');
      view.innerHTML = '<div style="font-weight:600;margin-bottom:6px;color:' + (good && j.done ? '#047857' : j.ok && !j.done ? '#b45309' : '#b91c1c') + '">' + esc(headTxt) + '</div>' +
        tbl('Steps', rep.steps, [['Step', 'step'], ['Status', 'status'], ['Message', 'message'], ['Code', 'errorcode'], ['ms', 'ms'], ['Order id', 'uniqueorderid'], ['Final', 'final']]) +
        tbl('Test orders (WMSV)', rep.test_orders, [['Order id', 'uniqueorderid'], ['Tag', 'tag'], ['Side', 'buyorsell'], ['Type', 'ordertype'], ['Validity', 'orderduration'], ['GTD', 'goodtilldate'], ['Price', 'price'], ['Trigger', 'triggerprice'], ['Status', 'orderstatus'], ['Error', 'error'], ['Entered', 'entrydatetime'], ['Last change', 'lastmodifiedtime']]) +
        tbl('Other orders (MOSL app)', rep.other_orders, [['Order id', 'uniqueorderid'], ['Side', 'buyorsell'], ['Type', 'ordertype'], ['Price', 'price'], ['Status', 'orderstatus']]) +
        tbl('Margin', rep.margin_summary, [['Item', 'particulars'], ['Amount', 'amount']]) +
        '<details><summary class="bom-note" style="cursor:pointer">Full reply</summary><pre style="white-space:pre-wrap;font-size:12px;background:#f7fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px">' + esc(JSON.stringify(j, null, 2)) + '</pre></details>';
      view.querySelectorAll('[data-ms-uid]').forEach(function (a) { a.addEventListener('click', function (e) { e.preventDefault(); $('bomMsUid').value = a.dataset.msUid; }); });
    };
    var send = async function (test, params, opts) {
      opts = opts || {};
      if (opts.fill) {
        if (!$('bomMsAllow').checked) { view.innerHTML = '<div class="bom-err">This test makes a REAL 1-lot trade — tick “Allow fill” first.</div>'; return; }
        if (!armed) { armed = true; setTimeout(function () { armed = false; }, 15000); view.innerHTML = '<div class="bom-err">“Allow fill” is ticked: this buys and sells 1 lot of GOLDPETAL for real. Click the button again within 15 s to send it.</div>'; return; }
        armed = false;
      }
      view.innerHTML = '<span class="bom-note">Sent — waiting for MOSL (up to 25 s)…</span>';
      var j = await api({ action: 'mosl_test', test: test, params: params || {}, password: $('bomMsPw').value, allow_fill: !!opts.fill, confirm_fill: opts.fill ? 'YES' : '' });
      if (!opts.keepPw) $('bomMsPw').value = '';
      if (j && j.req) lastReq = j.req;
      show(j);
    };
    var num = function (id) { var v = Number($(id).value); return v > 0 ? v : undefined; };
    $('bomMsStatus').addEventListener('click', function () { send('status', {}, { keepPw: true }); });
    $('bomMsScrip').addEventListener('click', function () { send('scrip', {}, { keepPw: true }); });
    $('bomMsLast').addEventListener('click', async function () {
      if (!lastReq) { view.innerHTML = '<span class="bom-note">Nothing sent yet in this window.</span>'; return; }
      show(await api({ action: 'mosl_result', req: lastReq }));
    });
    $('bomMsPlace').addEventListener('click', function () {
      send('place', { side: $('bomMsSide').value, type: $('bomMsType').value, price: num('bomMsPx'), trigger: num('bomMsTrg'), duration: $('bomMsDur').value,
        gtd: $('bomMsGtd').value.trim() || undefined, amo: $('bomMsAmo').checked ? 'Y' : 'N' });
    });
    $('bomMsCarry').addEventListener('click', function () { send('carry_set', { amo: 'N' }); });
    $('bomMsCarryAmo').addEventListener('click', function () { send('carry_set', { amo: 'Y' }); });
    $('bomMsMod').addEventListener('click', function () { send('modify', { uid: $('bomMsUid').value.trim(), price: num('bomMsNPx'), trigger: num('bomMsNTrg') }); });
    $('bomMsMod30').addEventListener('click', function () { send('modify_repeat', { uid: $('bomMsUid').value.trim(), n: 30 }); });
    $('bomMsCan').addEventListener('click', function () { send('cancel', { uid: $('bomMsUid').value.trim() }); });
    $('bomMsCanAll').addEventListener('click', function () { send('cancel_all', {}); });
    $('bomMsBurst').addEventListener('click', function () { send('rate_burst', {}); });
    $('bomMsBand').addEventListener('click', function () { send('band_test', {}); });
    $('bomMsPassed').addEventListener('click', function () { send('passed_stop', {}); });
    $('bomMsFeedMod').addEventListener('click', function () { send('feed_modify', { minutes: 1 }); });
    $('bomMsFeed').addEventListener('click', function () { send('feed_watch', { minutes: num('bomMsMin') || 5, reconnect: $('bomMsRecon').checked }); });
    $('bomMsRT').addEventListener('click', function () { send('round_trip', {}, { fill: true }); });
    $('bomMsChase').addEventListener('click', function () { send('chase', { seconds: num('bomMsSec') || 180 }, { fill: true }); });
    $('bomMsPair').addEventListener('click', function () { send('pair', { seconds: num('bomMsSec') || 180 }, { fill: true }); });
  }

  function gttRender() {
    var box = document.getElementById('bomGtt'); if (!box) return;
    var a = BOM.acct, $ = function (id) { return document.getElementById(id); };
    var inp = function (id, w, v) { return '<input id="' + id + '" class="r" style="width:' + w + 'px" value="' + (v || '') + '">'; };
    var typ = function (id) { return '<select id="' + id + '"><option value="LIMIT">Limit</option><option value="MARKET">Market (after trigger)</option></select>'; };
    box.innerHTML =
      '<div class="bom-note" style="margin-bottom:10px">Test only (dev site): GTT orders sent through the Fyers API from the order server. Account: <b>' +
        (a ? esc((a.investor_short || a.account || '') + ' › ' + (a.broker_code === 'FYERS' ? 'Fyers' : a.broker_code)) : 'pick one on New order') +
        '</b>. Each leg must be ≥ 10% away from the price unless “Allow trigger” is ticked.</div>' +
      '<div style="display:grid;grid-template-columns:repeat(8,auto);gap:8px 12px;align-items:center;justify-content:start">' +
        '<span>Contract</span><input id="bomGttSym" class="bom-sym-in" style="width:220px" value="MCX:GOLDPETAL26DECFUT">' +
        '<span>Side</span><select id="bomGttSide"><option value="BUY">BUY</option><option value="SELL">SELL</option></select>' +
        '<span>Lots</span>' + inp('bomGttLots', 60, '1') + '<span>LTP</span><b id="bomGttLtp">…</b>' +
        '<span>Leg 1</span>' + typ('bomGttType') + '<span>Trigger</span>' + inp('bomGttTrig', 100) + '<span>Limit</span>' + inp('bomGttPx', 100) + '<span></span><span></span>' +
        '<span class="bomGttL2" style="display:none">Leg 2</span><span class="bomGttL2" style="display:none">' + typ('bomGttType2') + '</span>' +
        '<span class="bomGttL2" style="display:none">Trigger</span><span class="bomGttL2" style="display:none">' + inp('bomGttTrig2', 100) + '</span>' +
        '<span class="bomGttL2" style="display:none">Limit</span><span class="bomGttL2" style="display:none">' + inp('bomGttPx2', 100) + '</span><span></span><span></span>' +
      '</div>' +
      '<div style="margin-top:8px;display:flex;gap:18px;flex-wrap:wrap">' +
        '<label><input type="checkbox" id="bomGttOco"> Two legs (OCO: leg 1 above the price, leg 2 below)</label>' +
        '<label><input type="checkbox" id="bomGttTag" checked> Order tag</label>' +
        '<label style="color:#b91c1c"><input type="checkbox" id="bomGttAllow"> Allow trigger (a REAL trade if the price reaches it)</label>' +
        '<span id="bomGttEdit" class="bom-note"></span>' +
      '</div>' +
      '<div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">Order password: <input type="password" id="bomGttPw" autocomplete="off">' +
        '<button class="bom-btn go" id="bomGttGo">Place GTT (test)</button><button class="bom-btn" id="bomGttBook">Read GTT book</button>' +
        '<button class="bom-btn" id="bomGttOrd">Read orders &amp; trades</button></div>' +
      '<div id="bomGttView" style="margin-top:12px;max-height:58vh;overflow:auto"></div>';
    var symIn = $('bomGttSym'), ltpEl = $('bomGttLtp'), editId = null;
    var view = $('bomGttView');
    var raw = function (o) { return '<details' + (typeof o === 'string' ? ' open' : '') + '><summary class="bom-note" style="cursor:pointer">Full reply</summary><pre style="white-space:pre-wrap;font-size:12px;background:#f7fafc;border:1px solid #e2e8f0;border-radius:8px;padding:10px">' + esc(typeof o === 'string' ? o : JSON.stringify(o, null, 2)) + '</pre></details>'; };
    var out = function (o, head) { view.innerHTML = (head || '') + raw(o); };
    var readLtp = async function () {
      ltpEl.textContent = '…';
      try {
        var d = await window.fyersCall({ action: 'quotes', symbols: [symIn.value.trim()] });
        var lp = d && d.d && d.d[0] && d.d[0].v && d.d[0].v.lp;
        ltpEl.textContent = lp ? price2(lp) : 'no price';
        if (lp && !editId) {
          var oco = $('bomGttOco').checked, buy = $('bomGttSide').value === 'BUY';
          var t1 = Math.round(lp * (oco ? 1.2 : (buy ? 0.8 : 1.2))), t2 = Math.round(lp * 0.8);
          $('bomGttTrig').value = t1; if ($('bomGttType').value === 'LIMIT') $('bomGttPx').value = t1;
          $('bomGttTrig2').value = t2; if ($('bomGttType2').value === 'LIMIT') $('bomGttPx2').value = t2;
        }
      } catch (e) { ltpEl.textContent = 'no price'; }
    };
    var syncType = function (t, px, tr) { var m = $(t).value === 'MARKET'; $(px).disabled = m; $(px).value = m ? '' : $(tr).value; };
    $('bomGttType').addEventListener('change', function () { syncType('bomGttType', 'bomGttPx', 'bomGttTrig'); });
    $('bomGttType2').addEventListener('change', function () { syncType('bomGttType2', 'bomGttPx2', 'bomGttTrig2'); });
    $('bomGttOco').addEventListener('change', function () { var on = this.checked; box.querySelectorAll('.bomGttL2').forEach(function (e) { e.style.display = on ? '' : 'none'; }); readLtp(); });
    symIn.addEventListener('change', readLtp);
    $('bomGttSide').addEventListener('change', readLtp);
    readLtp();
    var api = async function (body) {
      var r = await fetch(window.SUPABASE_URL + '/functions/v1/wms-broker-order', { method: 'POST', headers: wmsEdgeHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) });
      return await r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; });
    };
    var acctBody = function () { return { investor_id: BOM.acct.investor_id, broker_id: BOM.acct.broker_id }; };
    var legs = function () {
      return { order_type: $('bomGttType').value, trigger_price: Number($('bomGttTrig').value), limit_price: Number($('bomGttPx').value),
               oco: $('bomGttOco').checked, order_type2: $('bomGttType2').value, trigger_price2: Number($('bomGttTrig2').value),
               limit_price2: Number($('bomGttPx2').value), allow_trigger: $('bomGttAllow').checked };
    };
    var stopEdit = function () { editId = null; $('bomGttGo').textContent = 'Place GTT (test)'; $('bomGttEdit').innerHTML = ''; };
    var head = function (j) { return '<div style="font-weight:600;margin-bottom:6px;color:' + (j.ok && j.result && j.result.status === 'placed' ? '#047857' : '#b91c1c') + '">' + esc(j.note || j.error || '') + '</div>'; };
    $('bomGttGo').addEventListener('click', async function () {
      if (!BOM.acct) { out('Pick the account on New order first.'); return; }
      if ($('bomGttAllow').checked && !confirmAllow()) return;
      var btn = this; btn.disabled = true; out('Sending… (the order server sends it to Fyers; up to 25 s)');
      try {
        var body = Object.assign({ confirm: true, password: $('bomGttPw').value, account: acctBody(), symbol: symIn.value.trim(), side: $('bomGttSide').value }, legs());
        var j = editId
          ? await api(Object.assign(body, { action: 'gtt_modify', gtt_id: editId, qty: Number($('bomGttEdit').dataset.qty || 0) }))
          : await api(Object.assign(body, { action: 'gtt_test', lots: Number($('bomGttLots').value), order_tag: $('bomGttTag').checked }));
        out(j, head(j)); if (editId && j.ok) stopEdit();
      } catch (e) { out('Could not reach the server: ' + e.message); }
      $('bomGttPw').value = ''; btn.disabled = false;
    });
    // "Allow trigger" needs a second click on Place — the screen asks once, in the page.
    var armed = false;
    function confirmAllow() {
      if (armed) { armed = false; return true; }
      armed = true; out('“Allow trigger” is ticked: this GTT can fire and make a REAL trade. Click Place again to send it.');
      setTimeout(function () { armed = false; }, 15000); return false;
    }
    var pick = function (o, keys) { for (var i = 0; i < keys.length; i++) { if (o[keys[i]] != null && o[keys[i]] !== '') return o[keys[i]]; } return ''; };
    var flat = function (o, pre, acc) { acc = acc || {}; Object.keys(o || {}).forEach(function (k) { var v = o[k]; if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, (pre ? pre + '.' : '') + k, acc); else acc[(pre ? pre + '.' : '') + k] = v; }); return acc; };
    $('bomGttBook').addEventListener('click', async function () {
      if (!BOM.acct) { out('Pick the account on New order first.'); return; }
      view.innerHTML = '<span class="bom-note">Reading the GTT book…</span>';
      var j = await api(Object.assign({ action: 'gtt_book' }, acctBody()));
      var rows = (j.gtt_book && j.gtt_book.orderBook) || [];
      var t = '<table class="bom-t" style="font-size:12px"><thead><tr><th>GTT id</th><th>Symbol</th><th>Side</th><th>Status</th><th>Details (prices / qty / tag)</th><th></th></tr></thead><tbody>' +
        rows.map(function (o, i) {
          var f = flat(o), det = Object.keys(f).filter(function (k) { return /price|trig|qty|tag|oco|leg|status|msg|message/i.test(k) && f[k] !== '' && f[k] != null; })
            .map(function (k) { return esc(k) + ' ' + esc(String(f[k])); }).join(' · ');
          var side = Number(pick(o, ['side', 'transactionType'])), st = pick(o, ['gtt_status', 'status']);
          return '<tr><td>' + esc(String(o.id || '')) + '</td><td>' + esc(String(o.symbol || '')) + '</td><td class="' + (side < 0 ? 'bom-sell' : 'bom-buy') + '">' + (side < 0 ? 'SELL' : side > 0 ? 'BUY' : '?') + '</td>' +
            '<td>' + esc(String(st)) + '</td><td style="white-space:normal">' + det + '</td>' +
            '<td style="white-space:nowrap"><button class="bom-btn" data-gtt-mod="' + i + '">Modify</button> <button class="bom-btn" data-gtt-can="' + i + '">Cancel</button></td></tr>';
        }).join('') + '</tbody></table>';
      out(j, rows.length ? t : '<span class="bom-note">No GTTs in the book (or an unexpected reply — see below).</span>');
      view.querySelectorAll('[data-gtt-can]').forEach(function (b) { b.addEventListener('click', async function () {
        var o = rows[Number(b.dataset.gttCan)];
        if (!$('bomGttPw').value) { alert_('Type the order password first, then Cancel.'); return; }
        b.disabled = true;
        var r = await api(Object.assign({ action: 'gtt_cancel', confirm: true, password: $('bomGttPw').value, account: acctBody(), gtt_id: String(o.id), symbol: o.symbol }));
        $('bomGttPw').value = ''; out(r, head(r));
      }); });
      view.querySelectorAll('[data-gtt-mod]').forEach(function (b) { b.addEventListener('click', function () {
        var o = rows[Number(b.dataset.gttMod)], f = flat(o);
        var find = function (re) { var k = Object.keys(f).find(function (x) { return re.test(x); }); return k ? f[k] : ''; };
        editId = String(o.id); symIn.value = o.symbol || symIn.value;
        $('bomGttSide').value = Number(pick(o, ['side', 'transactionType'])) < 0 ? 'SELL' : 'BUY';
        $('bomGttTrig').value = find(/trig.*1|leg1.*trig|^trigger_?price$|^triggerPrice$/i);
        $('bomGttPx').value = find(/(limit_?)?price.*1$|leg1.*price$|^price$|^limitPrice$/i);
        $('bomGttGo').textContent = 'Modify GTT ' + editId;
        $('bomGttEdit').dataset.qty = find(/qty/i);
        $('bomGttEdit').innerHTML = 'Editing GTT <b>' + esc(editId) + '</b> (qty ' + esc(String(find(/qty/i))) + ') — check the prices, then click Modify. <a href="#" id="bomGttStop">stop editing</a>';
        $('bomGttStop').addEventListener('click', function (e) { e.preventDefault(); stopEdit(); });
        readLtp();
      }); });
    });
    function alert_(m) { view.insertAdjacentHTML('afterbegin', '<div class="bom-err" style="margin-bottom:6px">' + esc(m) + '</div>'); }
    $('bomGttOrd').addEventListener('click', async function () {
      if (!BOM.acct) { out('Pick the account on New order first.'); return; }
      view.innerHTML = '<span class="bom-note">Reading today’s orders and trades…</span>';
      var j = await api(Object.assign({ action: 'gtt_orders' }, acctBody()));
      var ob = (j.orders && j.orders.orderBook) || [], tb = (j.trades && j.trades.tradeBook) || [];
      var tbl = function (title, rows, cols) {
        return '<div style="font-weight:600;margin:8px 0 4px">' + title + ' (' + rows.length + ')</div><table class="bom-t" style="font-size:12px"><thead><tr>' + cols.map(function (c) { return '<th>' + c[0] + '</th>'; }).join('') + '</tr></thead><tbody>' +
          rows.map(function (o) { return '<tr>' + cols.map(function (c) { return '<td>' + esc(String(pick(o, c[1]))) + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table>';
      };
      out(j, tbl('Orders today', ob, [['Time', ['orderDateTime']], ['Order id', ['id']], ['Symbol', ['symbol']], ['Side', ['side']], ['Qty', ['qty']], ['Type', ['type']], ['Status', ['status']], ['Filled', ['filledQty']], ['Avg', ['tradedPrice']], ['Tag', ['orderTag']], ['Message', ['message']]]) +
        tbl('Trades today', tb, [['Time', ['orderDateTime']], ['Order id', ['orderNumber', 'id']], ['Symbol', ['symbol']], ['Side', ['side']], ['Qty', ['tradedQty', 'qty']], ['Price', ['tradePrice', 'tradedPrice']], ['Tag', ['orderTag']]]));
    });
  }

  // ---------------------------------------------------------------------------
  // Today's orders
  // ---------------------------------------------------------------------------
  // The chip beside × : 'ok' = every order final and booked (nothing pending — safe to close); 'wip' = still working.
  function setDone(state, n) {
    var el = document.getElementById('bomDone'); if (!el) return;
    el.className = 'bom-done' + (state ? ' ' + state : '');
    el.textContent = state === 'ok' ? '✓ All done — nothing pending' : state === 'wip' ? '⏳ ' + n + ' order' + (n === 1 ? '' : 's') + ' still working — keep open' : '';
  }
  function stopPoll() { if (BOM.pollTimer) { clearTimeout(BOM.pollTimer); BOM.pollTimer = null; } }
  async function loadToday() {
    stopPoll();
    var box = document.getElementById('bomToday');
    if (!box) return;
    var ist = new Date(Date.now() + 330 * 60000);
    var startUtc = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()) - 330 * 60000).toISOString();
    try {
      var cmds = await fetch(window.SUPABASE_URL + '/rest/v1/wms_live_commands?select=id,created_at,status,broker_status,filled_qty,avg_fill_price,error_message,payload,action,order_kind,broker_symbol,validity' +
        // both formats (18-Dec-2026, Build Plan 4.2): old rows carry _manual_meta, new-format rows _meta (cancel rows of a roll left out)
        // + overnight (CARRY) orders from earlier days that are still working (21-Dec), so they stay in view until they end
        '&signal_source=eq.manual&and=' + encodeURIComponent('(or(payload->_manual_meta->>placed_via.in.(broker_order_modal,broker_order_rollover),payload->_meta->>placed_via.in.(broker_order_modal,broker_order_rollover)),' +
          'or(created_at.gte."' + startUtc + '",and(validity.eq.CARRY,status.in.(pending,claimed,placed))))') + '&order=created_at.desc&limit=100',
        { headers: wmsHeaders() }).then(function (x) { return x.json(); });
      if (!Array.isArray(cmds)) throw new Error((cmds && cmds.message) || 'could not read');
      var lines = cmds.length ? await fetch(window.SUPABASE_URL + '/rest/v1/at2_trade?select=entry_command_id,trader_id,status,qty_lots,entry_price&entry_command_id=in.(' +
        cmds.map(function (c) { return c.id; }).join(',') + ')', { headers: wmsHeaders() }).then(function (x) { return x.json(); }) : [];
      var working = false, pending = 0;
      box.innerHTML = cmds.length ? cmds.map(function (c) {
        var pl = c.payload || {}, bs = String(c.broker_status || c.status || '').toUpperCase();
        var cls = bs === 'FILLED' ? 'done' : (bs === 'REJECTED' || bs === 'CANCELLED' || bs === 'EXPIRED' || c.status === 'error') ? 'bad' : 'wip';
        var mine = (Array.isArray(lines) ? lines : []).filter(function (l) { return l.entry_command_id === c.id; });
        if (cls === 'wip' || (cls === 'done' && mine.some(function (l) { return l.status === 'pending' || l.status === 'open_unprotected'; }))) { working = true; pending++; }
        var tIst = new Date(new Date(c.created_at).getTime() + 330 * 60000).toISOString(), t = tIst.slice(11, 16);
        if (c.created_at < startUtc) t = tIst.slice(8, 10) + '-' + ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][Number(tIst.slice(5, 7)) - 1] + ' ' + t;   // an earlier day's overnight order
        // New format (action set): lots, side BUY/SELL, the broker symbol column, kind column; old: Fyers payload
        var nf = !!c.action, meta = (nf ? pl._meta : pl._manual_meta) || {};
        var isRoll = !!meta.roll, sell = nf ? pl.side === 'SELL' : pl.side === -1;
        var qtyTxt = nf ? (pl.lots + (Number(pl.lots) === 1 ? ' lot' : ' lots')) : qtyFmt(pl.qty);
        var kindTxt = nf ? (c.order_kind === 'LIMIT' ? 'limit ' + price2(pl.price) : 'market') : (pl.type === 1 ? 'limit ' + price2(pl.limitPrice) : 'market');
        return '<div class="bom-ord"><span class="bom-note">' + t + '</span> ' + (isRoll ? '<span class="bom-badge" title="Rollover ' + esc(meta.leg_role === 'roll_exit' ? 'exit' : 'entry') + ' leg">roll</span> ' : '') + '<b class="' + (sell ? 'bom-sell' : 'bom-buy') + '">' + (sell ? 'SELL' : 'BUY') + ' ' + qtyTxt + '</b> ' + esc((nf ? c.broker_symbol : pl.symbol) || '') +
          ' · ' + kindTxt + (c.validity === 'CARRY' ? ' · <b>overnight</b>' : '') +
          ' &nbsp;<span class="bom-st ' + cls + '">' + esc(bs || 'QUEUED') + '</span>' +
          (c.filled_qty ? ' <span class="bom-note">filled ' + (nf ? c.filled_qty + ' lot' + (c.filled_qty === 1 ? '' : 's') : qtyFmt(c.filled_qty)) + ' @ ' + price2(c.avg_fill_price) + '</span>' : '') +
          (c.error_message ? ' <span class="bom-err">' + esc(String(c.error_message).slice(0, 160)) + '</span>' : '') +
          '<div class="bom-split">' + mine.map(function (l) { return esc(invName(l.trader_id)) + ' ' + l.qty_lots + ' · ' + esc(l.status); }).join(' &nbsp;|&nbsp; ') + '</div></div>';
      }).join('') : '<span class="bom-note">No broker orders from this screen today.</span>';
      setDone(!cmds.length ? '' : working ? 'wip' : 'ok', pending);
      if (working && BOM.tab === 'today' && document.getElementById('bomOverlay').classList.contains('show')) BOM.pollTimer = setTimeout(loadToday, 5000);
    } catch (e) { setDone(''); box.innerHTML = '<span class="bom-err">Could not read today\'s orders: ' + esc(e.message) + '</span>'; }
  }
  // When the app comes back to the front, re-read once (phone-ready, Plan §6.1 item 6).
  document.addEventListener('visibilitychange', function () {
    if (!document.hidden && BOM.tab === 'today' && document.getElementById('bomOverlay') && document.getElementById('bomOverlay').classList.contains('show')) loadToday();
  });

  // ---------------------------------------------------------------------------
  // The ribbon button (desktop only for now — the phone version is phase 6)
  // ---------------------------------------------------------------------------
  function wireButton() {
    var b = document.getElementById('trBrokerOrderBtn');
    if (!b) return;
    injectStyles();
    if (window.WMS_PHONE) { b.style.display = 'none'; if (b.parentNode) b.parentNode.style.width = 'auto'; return; }
    b.addEventListener('click', bomOpen);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wireButton); else wireButton();
})();
