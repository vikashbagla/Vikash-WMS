// ============================================================================
// m-trader.js — PHONE LAYER: what a trader's login sees (Trader Desk Plan v1, row 2.2, 31-Dec-2026)
// ----------------------------------------------------------------------------
// Loaded with the phone layer; does nothing unless the login holds 'trader_desk:read' (window.wmsIsTrader, app.html).
// • Same pages as the owner's phone: Trading (Portfolio, F&O, Watchlist, Txns) and Statements, with his own rows.
//   Which rows he gets, and what is blank in them, is decided by the database (migration 249), never here.
// • Not shown to him: New Entry, International, saved views, Investor / Trader / Broker, and price alerts.
// • His watchlist: the only thing he can change, so New Watchlist and Reorder, which the owner's phone hides, are on.
// No calculation here.
// ============================================================================
(function () {
    var tries = 0;
    function known() { var a = window.wmsAccess; return !!(a && a.caps); }          // grants read (never set for the owner)
    function start() {
        if (!known()) { if (++tries < 480) setTimeout(start, 125); return; }
        if (typeof window.wmsIsTrader !== 'function' || !window.wmsIsTrader()) return;
        document.documentElement.classList.add('wms-trader');                       // the rest is in m-styles.css
        // Price alerts are not for his login: a double tap on a price must not open the alert box.
        document.addEventListener('dblclick', function (e) {
            if (e.target.closest && e.target.closest('.wl-sec-price')) { e.preventDefault(); e.stopPropagation(); }
        }, true);
    }
    start();
})();
