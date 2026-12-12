// ============================================================================
// scalp-calc.js — every Scalp dashboard figure, worked out in ONE place.
//
// Scalp Dashboard Plan v2 §6 ("How each figure is worked out") is the spec: each
// function below names the §6 row it implements. The desktop page (scalp-dash.js)
// and, later, the phone use this file, so the two can never disagree (principle 4).
//
// Pure functions only: no DOM, no fetch, no formatting. Inputs are the rows that
// scalp_dash_read (migration 207) returns. Runs in the browser (window.ScalpCalc)
// and in node for the tests (tests/scalp-calc.test.mjs in the backend repo).
// Rule A.1.2: var declarations.
// ============================================================================
(function (root) {
    'use strict';

    var IST_MS = 330 * 60 * 1000;   // India is UTC+05:30, no daylight saving
    var DAY_MS = 86400000;
    var OPEN = { pending: 1, open_unprotected: 1, open_protected: 1, closing: 1 };

    function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
    function ts(v) { return v ? new Date(v).getTime() : null; }
    function isLong(r) { return String(r.side || 'LONG').toUpperCase() !== 'SHORT'; }
    function isOpen(r) { return !!OPEN[r.status]; }
    function isClosed(r) { return r.status === 'closed'; }

    /** 'YYYY-MM-DD' of a time in India. */
    function istDate(t) {
        var d = new Date((typeof t === 'number' ? t : ts(t)) + IST_MS);
        return d.toISOString().slice(0, 10);
    }
    /** Start of an India calendar day, as a UTC millisecond time. */
    function istDayStart(dateStr) { return Date.parse(dateStr + 'T00:00:00Z') - IST_MS; }

    // ── Time range (§5 B) ───────────────────────────────────────────────────
    /** First day of the financial year (1-Apr) that contains `now`. */
    function fyStart(now) {
        var d = istDate(now); var y = Number(d.slice(0, 4)); var m = Number(d.slice(5, 7));
        return (m >= 4 ? y : y - 1) + '-04-01';
    }
    /**
     * { from, to } in ms for a range key. 1d = today's session (from India midnight);
     * 1w/1m/3m/6m/1y rolling back from now; YTD and FY from 1-Apr; All = no lower bound;
     * custom = { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD' } (to inclusive).
     */
    function rangeBounds(key, now, custom) {
        now = now || Date.now();
        var back = { '1w': 7, '1m': 30, '3m': 91, '6m': 182, '1y': 365 };
        if (key === '1d') return { from: istDayStart(istDate(now)), to: now };
        if (back[key]) return { from: now - back[key] * DAY_MS, to: now };
        if (key === 'YTD' || key === 'FY') return { from: istDayStart(fyStart(now)), to: now };
        if (key === 'custom' && custom && custom.from) {
            return { from: istDayStart(custom.from), to: custom.to ? istDayStart(custom.to) + DAY_MS - 1 : now };
        }
        return { from: null, to: now };   // All
    }
    function inRange(t, rg) { return t != null && (rg.from == null || t >= rg.from) && t <= rg.to; }

    // ── Filters (§5 B): strategies, books, direction. Empty list = all. ─────
    function filterRungs(rungs, f) {
        f = f || {};
        return (rungs || []).filter(function (r) {
            if (f.strategies && f.strategies.length && f.strategies.indexOf(r.strategy_id) < 0) return false;
            if (f.books && f.books.length && f.books.indexOf(r.book_id) < 0) return false;
            if (f.direction && f.direction.length) {
                var d = isLong(r) ? 'long' : 'short';
                if (f.direction.indexOf(d) < 0) return false;
            }
            return true;
        });
    }

    // ── Charges (§6 "Charges") ─────────────────────────────────────────────
    /** Booked charges on the rung's own entry and exit ledger rows; trader charges added for a trader's book. */
    function rungCharges(r, book) {
        var c = num(r.entry_charges) + num(r.exit_charges);
        var traderBook = book && book.trader_id && book.investor_id && book.trader_id !== book.investor_id;
        if (traderBook) c += num(r.entry_trader_charges) + num(r.exit_trader_charges);
        return c;
    }
    /** Realised P&L of one closed rung after its booked charges. */
    function rungNet(r, book) { return num(r.realised_pnl) - rungCharges(r, book); }

    // ── Realised (§6 rows 1–3) ──────────────────────────────────────────────
    function realised(rungs, rg, booksById) {
        var out = { gross: 0, charges: 0, net: 0, count: 0, wins: 0, losses: 0, lots: 0 };
        (rungs || []).forEach(function (r) {
            if (!isClosed(r) || !inRange(ts(r.exit_at), rg)) return;
            var b = booksById ? booksById[r.book_id] : null;
            var g = num(r.realised_pnl), c = rungCharges(r, b);
            out.gross += g; out.charges += c; out.net += g - c; out.count++; out.lots += num(r.qty_lots);
            if (g - c > 0) out.wins++; else if (g - c < 0) out.losses++;
        });
        return out;
    }

    // ── Open book (§6 Unrealised, Exposure, Margin) ─────────────────────────
    /** Live price of a rung's contract: the live feed first, else the last close. */
    function priceOf(symbol, ltp, lastClose) {
        var p = ltp ? num(ltp[symbol]) : 0;
        if (p > 0) return { price: p, live: true };
        p = lastClose ? num(lastClose[symbol]) : 0;
        return { price: p, live: false };
    }
    function units(r) { return num(r.qty_open_units != null ? r.qty_open_units : r.qty_units); }
    function rungUnrealised(r, price) {
        if (!(price > 0) || !(num(r.entry_price) > 0)) return 0;
        var d = price - num(r.entry_price);
        return (isLong(r) ? d : -d) * units(r);
    }
    function rungExposure(r) { return num(r.entry_price) * units(r); }

    function openBook(rungs, ltp, lastClose, booksById) {
        var out = { rungs: 0, lots: 0, units: 0, exposure: 0, margin: 0, unrealised: 0, worst: null, priced: true, points: 0 };
        (rungs || []).forEach(function (r) {
            if (!isOpen(r) || r.status === 'pending') return;
            var p = priceOf(r.symbol, ltp, lastClose);
            var u = rungUnrealised(r, p.price);
            var e = rungExposure(r);
            var b = booksById ? booksById[r.book_id] : null;
            out.rungs++; out.lots += num(r.qty_lots); out.units += units(r);
            out.exposure += e; out.margin += e * marginRate(b) / 100;
            out.unrealised += u;
            if (!(p.price > 0)) out.priced = false;
            if (out.worst == null || u < out.worst) out.worst = u;
        });
        return out;
    }

    /** §6 Margin: the trading account's margin rate (Q4, for now), as a percent. */
    function marginRate(book) { return book && book.account ? num(book.account.margin_rate) : 0; }

    // ── C4: grid snapshot per strategy (§5 D) ───────────────────────────────
    /**
     * For one strategy and the chosen books: lots used, rungs left to the cap, cap price,
     * exposure and margin now and at the cap. A short grid is the mirror (sells on a rise).
     */
    function gridSnapshot(strategy, books, rungs, ltp, lastClose) {
        var sp = (strategy && strategy.params) || {};
        var long = String(sp.direction || 'long').toLowerCase() !== 'short';
        var step = num(sp.entry_interval);
        var lo = num(sp.band_lower), hi = num(sp.band_upper);
        var out = { lotsUsed: 0, lotCap: 0, rungsLeft: 0, capPrice: null, nextBuy: null,
                    exposureNow: 0, marginNow: 0, exposureCap: 0, marginCap: 0, unrealised: 0, open: [] };
        (books || []).forEach(function (b) {
            var mine = (rungs || []).filter(function (r) { return r.book_id === b.id && isOpen(r); });
            var used = mine.reduce(function (n, r) { return n + num(r.qty_lots); }, 0);
            var per = Math.max(1, num(b.exposure_factor) || 1);
            var lotSize = b.contract ? num(b.contract.lot_size) : 0;
            var rate = marginRate(b);
            var left = Math.max(0, Math.floor((num(b.lot_cap) - used) / per));
            var nb = num(b.next_entry_level) || null;
            var expNow = mine.reduce(function (s, r) { return s + rungExposure(r); }, 0);
            var expAdd = 0, lastLevel = null, k;
            for (k = 0; k < left && nb != null; k++) {
                var lvl = long ? nb - k * step : nb + k * step;
                if (long ? lvl < lo : lvl > hi) break;   // never beyond the band
                expAdd += lvl * per * lotSize; lastLevel = lvl;
            }
            out.lotsUsed += used; out.lotCap += num(b.lot_cap); out.rungsLeft += left;
            out.exposureNow += expNow; out.marginNow += expNow * rate / 100;
            out.exposureCap += expNow + expAdd; out.marginCap += (expNow + expAdd) * rate / 100;
            if (lastLevel != null) out.capPrice = out.capPrice == null ? lastLevel
                : (long ? Math.min(out.capPrice, lastLevel) : Math.max(out.capPrice, lastLevel));
            if (nb != null) out.nextBuy = out.nextBuy == null ? nb : (long ? Math.max(out.nextBuy, nb) : Math.min(out.nextBuy, nb));
            mine.forEach(function (r) {
                var p = priceOf(r.symbol, ltp, lastClose);
                out.unrealised += rungUnrealised(r, p.price);
                out.open.push({ entry: num(r.entry_price), target: num(r.target), lots: num(r.qty_lots), rung_no: r.rung_no, tp: tpState(r) });
            });
        });
        return out;
    }

    // ── Take-profit state (§6 last row; §5 E point 3) ───────────────────────
    var TP_RANK = { green: 0, amber: 1, red: 2 };
    /** green = resting · amber = parked (price range) · red = unprotected (or no state at all). */
    function tpState(r) {
        if (!isOpen(r) || r.status === 'pending') return null;
        var st = r.tp_state && r.tp_state.state;
        if (st === 'resting' || st === 'cancel_sent') return 'green';
        if (st === 'parked') return 'amber';
        return 'red';
    }
    function worstTp(list) {
        var w = null;
        (list || []).forEach(function (s) { if (s && (w == null || TP_RANK[s] > TP_RANK[w])) w = s; });
        return w;
    }

    // ── Daily marked-to-market series (§6 MTM, drawdown, deepest loss) ──────
    /**
     * One point per India trading day from the first entry to today:
     *   value = realised to date (after charges) + open rungs at that day's close.
     * Today uses the live price when there is one. Days come from the close list plus
     * every entry / exit day, so a day with a fill and no stored close still appears.
     */
    function mtmSeries(rungs, closes, ltp, booksById, now) {
        now = now || Date.now();
        var list = (rungs || []).filter(function (r) { return r.entry_at && (isOpen(r) || isClosed(r)); });
        if (!list.length) return [];
        var closeBy = {};   // symbol -> { date: close }
        (closes || []).forEach(function (c) { (closeBy[c.symbol] = closeBy[c.symbol] || {})[c.date] = num(c.close); });
        var days = {};
        list.forEach(function (r) { days[istDate(r.entry_at)] = 1; if (r.exit_at) days[istDate(r.exit_at)] = 1; });
        (closes || []).forEach(function (c) { days[c.date] = 1; });
        var today = istDate(now); days[today] = 1;
        var first = list.reduce(function (m, r) { var d = istDate(r.entry_at); return d < m ? d : m; }, today);
        var keys = Object.keys(days).filter(function (d) { return d >= first && d <= today; }).sort();

        function closeOn(sym, d) {   // that day's close, else the latest earlier close
            var m = closeBy[sym] || {}; if (m[d]) return m[d];
            var best = null; Object.keys(m).forEach(function (k) { if (k <= d && (best == null || k > best)) best = k; });
            return best ? m[best] : 0;
        }
        return keys.map(function (d) {
            var end = istDayStart(d) + DAY_MS - 1;
            var real = 0, open = 0, exposure = 0;
            list.forEach(function (r) {
                var ein = ts(r.entry_at), eout = ts(r.exit_at);
                if (ein > end) return;
                var b = booksById ? booksById[r.book_id] : null;
                if (isClosed(r) && eout != null && eout <= end) { real += rungNet(r, b); return; }
                var px = (d === today) ? (priceOf(r.symbol, ltp, null).price || closeOn(r.symbol, d)) : closeOn(r.symbol, d);
                open += rungUnrealised(r, px);
                exposure += num(r.entry_price) * num(r.qty_units);
            });
            return { date: d, realised: real, mtm: real + open, exposure: exposure };
        });
    }

    /** §6 Worst drawdown: the largest fall from an earlier peak of the daily MTM, within the range. */
    function worstDrawdown(series, rg) {
        var pts = (series || []).filter(function (p) { return inRange(istDayStart(p.date) + DAY_MS - 1, rg) || inRange(istDayStart(p.date), rg); });
        var peak = null, peakDate = null, best = { amount: 0, from: null, to: null, recovered: true };
        pts.forEach(function (p) {
            if (peak == null || p.mtm > peak) { peak = p.mtm; peakDate = p.date; }
            var dd = peak - p.mtm;
            if (dd > best.amount) best = { amount: dd, from: peakDate, to: p.date, recovered: false, peak: peak };
        });
        if (best.amount > 0) {
            var after = pts.filter(function (p) { return p.date > best.to; });
            best.recovered = after.some(function (p) { return p.mtm >= best.peak; });
        }
        return best;
    }
    /** §6 Deepest net MTM loss: lowest daily MTM below zero in the range; 0 if never below. */
    function deepestLoss(series, rg) {
        var low = 0, date = null;
        (series || []).forEach(function (p) {
            if (!inRange(istDayStart(p.date), rg) && !inRange(istDayStart(p.date) + DAY_MS - 1, rg)) return;
            if (p.mtm < low) { low = p.mtm; date = p.date; }
        });
        return { amount: low, date: date };
    }

    // ── Exposure over time (§6 Peak exposure, Average margin in use) ────────
    /** Entry / exit events in time order: exposure steps up at each fill and down at each exit. */
    function exposureSteps(rungs, booksById) {
        var ev = [];
        (rungs || []).forEach(function (r) {
            if (!r.entry_at || !(isOpen(r) || isClosed(r)) || r.status === 'pending') return;
            var e = num(r.entry_price) * num(r.qty_units);
            var m = e * marginRate(booksById ? booksById[r.book_id] : null) / 100;
            ev.push({ t: ts(r.entry_at), e: e, m: m });
            if (isClosed(r) && r.exit_at) ev.push({ t: ts(r.exit_at), e: -e, m: -m });
        });
        ev.sort(function (a, b) { return a.t - b.t || a.e - b.e; });   // exits before entries at the same moment
        return ev;
    }
    /** Largest combined exposure held at one moment within the range, with its time and margin. */
    function peakExposure(rungs, rg, booksById) {
        var ev = exposureSteps(rungs, booksById);
        var e = 0, m = 0, started = false, best = { exposure: 0, margin: 0, at: null };
        function cand(t) { if (e > best.exposure + 1e-9) best = { exposure: e, margin: m, at: t }; }
        ev.forEach(function (x) {
            if (rg.from != null && x.t < rg.from) { e += x.e; m += x.m; return; }
            if (!started) { started = true; if (rg.from != null) cand(rg.from); }
            if (x.t > rg.to) return;
            e += x.e; m += x.m; cand(x.t);
        });
        if (!started && rg.from != null) cand(rg.from);
        return best;
    }
    /** Time-weighted margin in use across the range (§6 Average margin in use). */
    function averageMargin(rungs, rg, booksById) {
        var ev = exposureSteps(rungs, booksById);
        if (!ev.length) return 0;
        var start = rg.from != null ? rg.from : ev[0].t;
        var end = rg.to;
        if (!(end > start)) return 0;
        var m = 0, area = 0, t = start;
        ev.forEach(function (x) {
            if (x.t <= start) { m += x.m; return; }
            if (x.t > end) return;
            area += m * (x.t - t); t = x.t; m += x.m;
        });
        area += m * (end - t);
        return area / (end - start);
    }
    /** §6 Return on margin: Realised P&L ÷ average margin in use; annualised × 365 ÷ days. */
    function returnOnMargin(realisedNet, avgMargin, rg, firstAt) {
        if (!(avgMargin > 0)) return { pct: null, annualised: null };
        var from = rg.from != null ? rg.from : firstAt;
        var days = from ? Math.max(1, (rg.to - from) / DAY_MS) : null;
        var pct = realisedNet / avgMargin * 100;
        return { pct: pct, annualised: days ? pct * 365 / days : null };
    }

    // ── C2: daily realised P&L by exit day ─────────────────────────────────
    function dailyRealised(rungs, rg, booksById) {
        var by = {};
        (rungs || []).forEach(function (r) {
            if (!isClosed(r) || !inRange(ts(r.exit_at), rg)) return;
            var d = istDate(r.exit_at);
            var x = by[d] || (by[d] = { date: d, net: 0, gross: 0, rungs: [] });
            var n = rungNet(r, booksById ? booksById[r.book_id] : null);
            x.net += n; x.gross += num(r.realised_pnl); x.rungs.push({ id: r.id, net: n, book_id: r.book_id, rung_no: r.rung_no });
        });
        return Object.keys(by).sort().map(function (k) { return by[k]; });
    }

    // ── C6: holding time (§6 Holding time) ─────────────────────────────────
    function holdingHours(r) {
        if (!isClosed(r) || !r.entry_at || !r.exit_at) return null;
        return (ts(r.exit_at) - ts(r.entry_at)) / 3600000;
    }
    var HOLD_BUCKETS = [
        { label: '< 1 h', max: 1 }, { label: '1–4 h', max: 4 }, { label: '4–24 h', max: 24 },
        { label: '1–3 d', max: 72 }, { label: '3–7 d', max: 168 }, { label: '> 7 d', max: Infinity }
    ];
    function holdingHistogram(rungs, rg) {
        var out = HOLD_BUCKETS.map(function (b) { return { label: b.label, count: 0 }; });
        (rungs || []).forEach(function (r) {
            if (!inRange(ts(r.exit_at), rg)) return;
            var h = holdingHours(r); if (h == null) return;
            for (var i = 0; i < HOLD_BUCKETS.length; i++) { if (h < HOLD_BUCKETS[i].max) { out[i].count++; break; } }
        });
        return out;
    }

    // ── C7: execution (§6 fill vs decision, time to fill) ──────────────────
    /** Per entry: slippage in points, signed so "worse" is positive; seconds from order written to filled. */
    function execution(rungs, rg) {
        var seen = {};
        return (rungs || []).filter(function (r) {
            return r.entry_at && r.decision_price != null && num(r.entry_price) > 0 && inRange(ts(r.entry_at), rg);
        }).map(function (r) {
            var d = num(r.entry_price) - num(r.decision_price);
            var secs = (r.order_written_at && r.order_filled_at) ? (ts(r.order_filled_at) - ts(r.order_written_at)) / 1000 : null;
            var key = (r.order_written_at || '') + '|' + r.book_id;
            var first = !seen[key]; seen[key] = 1;
            return { id: r.id, book_id: r.book_id, at: r.entry_at, points: isLong(r) ? d : -d, seconds: secs, firstOfOrder: first };
        });
    }

    // ── Expiry / roll (§5 A, C4, E): amber from 2 days before the roll day ──
    /**
     * Roll day = `roll_days_before` trading days back from expiry, the expiry day = day 1 — the
     * engine's own rule (wms-scalp scalp_roll.ts rollDay, Redo D3). `openDays` = the contract's trading
     * days up to expiry, from the market calendar (scalp_dash_read returns them). Display only.
     */
    function rollDay(expiry, daysBefore, openDays) {
        if (!expiry) return null;
        var days = (openDays && openDays.length ? openDays : [expiry]).filter(function (d) { return d <= expiry; }).sort();
        if (!days.length) return null;
        var n = Math.max(1, Math.floor(Number(daysBefore) || 1));
        var idx = days.length - n;
        return idx >= 0 ? days[idx] : days[0];
    }
    function rollSoon(rollDate, now) {
        if (!rollDate) return false;
        var days = (Date.parse(rollDate + 'T00:00:00Z') - Date.parse(istDate(now || Date.now()) + 'T00:00:00Z')) / DAY_MS;
        return days <= 2;
    }

    /** Last stored close per symbol (for an open rung when the live feed has no price). */
    function lastCloses(closes) {
        var out = {}, at = {};
        (closes || []).forEach(function (c) { if (!at[c.symbol] || c.date > at[c.symbol]) { at[c.symbol] = c.date; out[c.symbol] = num(c.close); } });
        return out;
    }

    var api = {
        istDate: istDate, istDayStart: istDayStart, fyStart: fyStart, rangeBounds: rangeBounds, inRange: inRange,
        filterRungs: filterRungs, rungCharges: rungCharges, rungNet: rungNet, realised: realised,
        priceOf: priceOf, rungUnrealised: rungUnrealised, rungExposure: rungExposure, openBook: openBook,
        marginRate: marginRate, gridSnapshot: gridSnapshot, tpState: tpState, worstTp: worstTp,
        mtmSeries: mtmSeries, worstDrawdown: worstDrawdown, deepestLoss: deepestLoss,
        peakExposure: peakExposure, averageMargin: averageMargin, returnOnMargin: returnOnMargin,
        dailyRealised: dailyRealised, holdingHours: holdingHours, holdingHistogram: holdingHistogram,
        execution: execution, rollDay: rollDay, rollSoon: rollSoon, lastCloses: lastCloses,
        isOpen: isOpen, isClosed: isClosed, isLong: isLong
    };
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else root.ScalpCalc = api;
})(typeof window !== 'undefined' ? window : this);
