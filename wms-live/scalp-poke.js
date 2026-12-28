// scalp-poke.js — the pure poke-decision for wms-scalp-ws (level-aware poking, mig 114 + 116).
// No dependencies + no side effects, so it is unit-tested directly (scalp-poke.test.mjs)
// while the driver stays untestable-in-prod. Given a symbol's cached state, the tick
// price, now, the first-entry cooldown, and whether we're in market hours, it returns
// { poke, why, set? } — `set` is the poke-state fields the caller merges onto the symbol.
export const PARKED_RETRY_MS = 5 * 60_000;
export function decidePoke(st, price, now, cooldownMs, inHours) {
  if (!inHours) return { poke: false, why: 'out-of-hours' };
  // Legacy fallback (pre-mig-114 universe: no band) — poke on move, no heartbeat.
  if (!st.levelAware) {
    if (st.lastPokePrice == null || Math.abs(price - st.lastPokePrice) >= st.threshold)
      return { poke: true, why: 'legacy-move', set: { lastPokePrice: price } };
    return { poke: false, why: 'legacy-still' };
  }
  // TARGET-CROSS (mig 116) — PAPER exits only: the universe sends `target` for paper books
  // only, because paper has no resting order and is booked only when the engine is poked.
  // LIVE is never sent a target (its resting LIMIT fills at the broker and re-arms on the
  // confirmed fill, never on a price-cross). NOT band-gated — a take-profit can sit outside
  // the entry band. Long exits up (price >= target); short exits down (price <= target).
  // One poke per target level (de-duped on lastCrossTarget); the next rung's target re-arms it.
  if (st.target != null) {
    const hit = st.direction === 'short' ? price <= st.target : price >= st.target;
    if (hit && st.lastCrossTarget !== st.target)
      return { poke: true, why: 'target-cross', set: { lastCrossTarget: st.target } };
  }
  // PARKED-NEAR (09-Dec-2026, Scalp S10 — owner's choice b): LIVE books only. A take-profit refused for "price range"
  // (outside the day's band) is parked; the exchange can widen the band during the day. When the price comes within
  // one target interval of the nearest parked target (`parkedNear`, from scalp_ws_books, mig 202), poke so the engine
  // tries it again. NOT band-gated (targets sit outside the band by definition). Re-pokes at most every
  // PARKED_RETRY_MS while the price stays near (each refused retry costs one queue row, refused before Fyers).
  if (st.parkedNear != null) {
    const hitP = st.direction === 'short' ? price <= st.parkedNear : price >= st.parkedNear;
    if (hitP && (st.lastParkedLevel !== st.parkedNear || now - (st.lastParkedMs || 0) >= PARKED_RETRY_MS))
      return { poke: true, why: 'parked-near', set: { lastParkedLevel: st.parkedNear, lastParkedMs: now } };
  }
  if (st.bandLo != null && price < st.bandLo) return { poke: false, why: 'below-band' };
  if (st.bandHi != null && price > st.bandHi) return { poke: false, why: 'above-band' };
  // FIRST-ENTRY: flat + in-band -> poke on the next tick, cooldown-throttled.
  if (st.firstEntry) {
    if (now - (st.lastFirstPokeMs || 0) >= cooldownMs)
      return { poke: true, why: 'first-entry', set: { lastFirstPokeMs: now } };
    return { poke: false, why: 'first-entry-cooldown' };
  }
  // ENTRY LEVEL-CROSS: poke once per (armed level, ARM EPOCH). The DB bumps armed_at
  // (mig 118) on a re-arm OR a lot_cap/band edit, which advances st.armEpoch and releases
  // this de-dupe -> a level that was declined earlier (e.g. the cap was full) re-pokes on the
  // next cross once the cap is raised. Without the epoch the once-per-level flag stuck forever.
  if (st.trigger == null) return { poke: false, why: 'no-trigger' };
  const crossKey = st.trigger + '@' + (st.armEpoch == null ? '' : st.armEpoch);
  const crossed = st.direction === 'short' ? price >= st.trigger : price <= st.trigger;
  if (crossed && st.lastCrossKey !== crossKey)
    return { poke: true, why: 'level-cross', set: { lastCrossKey: crossKey } };
  // RE-ARM CROSS (v7 M27): the universe hands us the ratchet trigger (arm -/+ 2E), non-null
  // ONLY for a FLAT book (a holding book gets null -> never poked). Poke when price crosses
  // it so the engine ratchets the arm toward price. De-duped on the level, exactly like
  // target-cross -- a ratchet moves the arm, so the universe sends a fresh level next time.
  if (st.rearm != null) {
    const hitR = st.direction === 'short' ? price <= st.rearm : price >= st.rearm;
    // De-dupe on (level, arm epoch): a ratchet moves the level; a manual poke (the dashboard
    // button bumps at2_book.armed_at → a new epoch, mig 118) releases it at the SAME level.
    const rearmKey = st.rearm + '@' + (st.armEpoch == null ? '' : st.armEpoch);
    if (hitR && st.lastCrossRearm !== rearmKey)
      return { poke: true, why: 'rearm-cross', set: { lastCrossRearm: rearmKey } };
  }
  return { poke: false, why: crossed ? 'already-poked-this-level' : 'not-crossed' };
}

// ── Roll-window driver decision (spec v8) — PURE ────────────────────────────
// The driver holds ONE rollover date and TWO times on it: a pre-open moment
// (Event A — advance the operating contract) and roll_time (Event B — the physical
// roll). This decides, per symbol, whether to fire either poke now.
//   Event A  → POST {action:'advance'} — a DB-only advance; fires once per rollover
//              date, at/after the pre-open minute, only while the OPERATING contract
//              is itself inside its roll window (advanceDue, so it can't re-fire once
//              advanced). De-duped on lastAdvanceDate.
//   Event B  → POST {action:'scan'} — a normal poke so the engine's roll-due check
//              (keyed to the HELD contract) fires even in a quiet market; repeats,
//              throttled, until the roll completes (the engine is idempotent).
// st carries: rollDate (YYYY-MM-DD IST | null), advanceDue (bool), rollMin (minutes-
// of-day from roll_time | null), lastAdvanceDate, lastRollPokeMs.
export function decideRollPoke(st, nowMs, todayIst, minNow, preopenMin, rollThrottleMs = 60000, advanceRetryMs = 120000) {
  const out = { advance: false, roll: false };
  if (!st) return out;
  // Event A — advance while the OPERATING contract is inside its OWN roll window (advanceDue,
  // from ws_universe), at/after the pre-open minute. It fires on the first trading morning of
  // the window and RETRIES every advanceRetryMs until the advance is CONFIRMED — the caller
  // sets lastAdvanceDate only on a confirmed advance (never on a defer), so a slightly-late
  // Fyers token doesn't lose Event A. This records only the ATTEMPT time (lastAdvanceTryMs);
  // it self-limits because advanceDue flips false the moment the advance lands.
  if (st.advanceDue && Number.isFinite(preopenMin) && minNow >= preopenMin
      && st.lastAdvanceDate !== todayIst
      && (nowMs - (st.lastAdvanceTryMs || 0)) >= advanceRetryMs) {
    out.advance = true;
    out.set = { ...(out.set || {}), lastAdvanceTryMs: nowMs };
  }
  // Event B — nudge a scan at/after roll_time on/after the rollover date (rollDate is keyed
  // to the HELD contract). Throttled; self-terminates once rolled (rollDate jumps forward to
  // the new contract, so todayIst < rollDate again).
  if (st.rollDate && st.rollMin != null && Number.isFinite(st.rollMin)
      && todayIst >= st.rollDate && minNow >= st.rollMin
      && (nowMs - (st.lastRollPokeMs || 0)) >= rollThrottleMs) {
    out.roll = true;
    out.set = { ...(out.set || {}), lastRollPokeMs: nowMs };
  }
  return out;
}

/** "HH:MM" → minutes-of-day, or null. */
export function hhmmToMin(s) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(s || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

// ── wms-scalp driver (Scalp Redo Plan v5 §3.8, tracker 5.1) — PURE helpers ──────────────────
// The driver now watches EACH BOOK (its own arm and contract — §3.8 1.1) and pokes the new engine
// `wms-scalp` with the books crossed on one tick (§3.8 3.1). decidePoke above is reused per book.

/** A book from scalp_ws_books() → the poke state decidePoke reads (keeps the book's poke memory in `prev`). */
export function bookPokeState(b, prev = {}) {
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  return {
    ...prev,
    bookId: b.book_id, mode: b.mode, symbol: b.symbol, levelAware: true,
    direction: b.direction === 'short' ? 'short' : 'long',
    bandLo: num(b.band_lower), bandHi: num(b.band_upper),
    trigger: num(b.arm), armEpoch: num(b.arm_epoch), firstEntry: !!b.first_entry,
    rearm: num(b.rearm_trigger), target: b.mode === 'paper' ? num(b.paper_target) : null,
    parkedNear: b.mode === 'live' ? num(b.parked_near) : null,
    // roll day, PAPER books (09-Dec-2026, Redo §3.8 1.2, mig 203): the nearest target of rungs still on the OLD contract
    oldSymbol: b.mode === 'paper' && b.paper_old ? (b.paper_old.symbol || null) : null,
    oldTarget: b.mode === 'paper' && b.paper_old ? num(b.paper_old.target) : null,
    session: b.session || null, rollMin: hhmmToMin(b.roll_time),
  };
}

/** "HH:MM[:SS]" → seconds of the day, or null. */
export function hmsToSec(s) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(String(s || ''));
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3] || 0) : null;
}

/** Ticks may poke only inside the book's session from the calendar (§3.8 1.3), and not in the first ~30 s
 *  after the open — entries then are the session-open poke's (§3.12, D4). */
export const ENTRY_DELAY_S = 30;
export function tickWindowOpen(session, secNow) {
  if (!session || !session.is_open) return false;
  const o = hmsToSec(session.open_time), c = hmsToSec(session.close_time);
  if (o == null || c == null) return false;
  return secNow >= o + ENTRY_DELAY_S && secNow <= c;
}

/** Session-open pokes (§3.8 2.4): at the bell → `bell` (unprotected check only); ~30 s later → `entries`.
 *  Each once per book per day, and only if the driver was already running at the bell (a restart later in the
 *  session is not a new open). Returns which to send now and the memory to keep. */
export function decideSessionPokes(st, todayIst, secNow, startedSec, startedDay) {
  const out = { bell: false, entries: false, set: {} };
  const s = st.session; if (!s || !s.is_open) return out;
  const o = hmsToSec(s.open_time); if (o == null) return out;
  const wasUp = startedDay < todayIst || startedSec <= o;
  if (!wasUp) return out;
  if (secNow >= o && st.bellDay !== todayIst) { out.bell = true; out.set.bellDay = todayIst; }
  if (secNow >= o + ENTRY_DELAY_S && st.entriesDay !== todayIst) { out.entries = true; out.set.entriesDay = todayIst; }
  return out;
}

/** Roll day, PAPER books only (Redo §3.8 1.2 — each paper target checked against its OWN contract's price; 09-Dec-2026,
 *  mig 203). Between 08:30 (the book moved to the new contract) and the roll, rungs still on the old contract have no
 *  order anywhere, so the driver watches the old contract's price for the nearest of their targets. One poke per
 *  target level (de-duped on lastOldTarget); the next old rung's target re-arms it. Market hours only. */
export function decideOldPaperPoke(st, oldPrice, inHours) {
  if (!inHours || st.mode !== 'paper' || st.oldTarget == null || !(oldPrice > 0)) return { poke: false };
  const hit = st.direction === 'short' ? oldPrice <= st.oldTarget : oldPrice >= st.oldTarget;
  if (hit && st.lastOldTarget !== st.oldTarget) return { poke: true, set: { lastOldTarget: st.oldTarget } };
  return { poke: false };
}

/** "Broker back" (Scalp Open Items 3.5, 16-Dec-2026, mig 209). `cur` = scalp_ws_broker(): wms-fyers' health row
 *  (status, stale_s), the enabled live books and the books with a rung marked "broker down". The order service is
 *  DOWN when its row says 'down' or is 3 min old; UP when 'subscribed' and fresh ('starting' is neither). Pokes:
 *    1. down → up: once, for every live book (take-profits marked "broker down" placed; entries re-decided);
 *    2. the driver's own start (e.g. the morning login restart): once, when the service is first seen up, only for
 *       the books with "broker down" rungs.
 *  Never on a timer — a broker still failing is not retried every minute. `mem` = { wasDown, startupPending }. */
export const BROKER_STALE_S = 180;
export function decideBrokerBack(mem, cur) {
  if (cur && Array.isArray(cur.books)) return decideBrokerBackPerService(mem, cur);
  if (!cur || cur.status == null) return { poke: false, set: {} };
  const stale = !(Number(cur.stale_s) < BROKER_STALE_S);
  const down = cur.status === 'down' || stale;
  const up = cur.status === 'subscribed' && !stale;
  if (down) return { poke: false, set: { wasDown: true } };
  if (!up) return { poke: false, set: {} };
  const live = Array.isArray(cur.live_books) ? cur.live_books : [];
  const marked = Array.isArray(cur.down_books) ? cur.down_books : [];
  if (mem.wasDown) return live.length ? { poke: true, why: 'broker-back', book_ids: live, set: { wasDown: false, startupPending: false } }
                                      : { poke: false, set: { wasDown: false, startupPending: false } };
  if (mem.startupPending) return marked.length ? { poke: true, why: 'start-marked', book_ids: marked, set: { startupPending: false } }
                                               : { poke: false, set: { startupPending: false } };
  return { poke: false, set: {} };
}

/** "Broker back" per order service (Scalp on Any Broker Plan v1, phase 3; migration 235). `cur.books` = one entry per
 *  enabled live book: its account's own service (`service`, e.g. wms-fyers / wms-mosl), that service's health
 *  (`up`, `status`, `stale_s`, `found`) and whether the book has a rung marked "broker down" (`down`).
 *  The same rules as above, kept PER SERVICE — a service is DOWN when its row says 'down', is 3 min old or is missing;
 *  UP when fresh and connected; 'starting' is neither (a routine restart is not an outage):
 *    1. a service goes down → up: once, for every live book on THAT service only;
 *    2. the driver's own start: once per service, when that service is first seen up, only for its books with
 *       "broker down" rungs (a service still down at the start is covered by rule 1 when it comes back).
 *  Never on a timer. `mem` = { services: { [service]: { wasDown, started } }, startupPending }. */
export function decideBrokerBackPerService(mem, cur) {
  const prev = (mem && mem.services) || {};
  const svcs = {};
  for (const k of Object.keys(prev)) svcs[k] = { ...prev[k] };
  const groups = new Map();
  for (const b of cur.books) {
    if (!b || !b.book_id) continue;
    const s = b.service || 'unknown';
    if (!groups.has(s)) groups.set(s, { anyDown: false, allUp: true, books: [], marked: [] });
    const g = groups.get(s);
    const stale = !(Number(b.stale_s) < BROKER_STALE_S);
    const isDown = b.found === false || b.status === 'down' || b.status === 'retry_stopped' || stale;   // retry_stopped: its connection gave up (DP2.3)
    const isUp = b.up === true && !stale;
    if (isDown) g.anyDown = true;
    if (!isUp) g.allUp = false;
    g.books.push(b.book_id);
    if (b.down) g.marked.push(b.book_id);
  }
  const ids = new Set(), why = [];
  for (const [s, g] of groups) {
    const m = svcs[s] || { wasDown: false, started: false };
    if (g.anyDown) { svcs[s] = { ...m, wasDown: true }; continue; }
    if (!g.allUp) { svcs[s] = m; continue; }                        // 'starting' — neither down nor up
    if (m.wasDown) { g.books.forEach((id) => ids.add(id)); why.push(`${s} back`); svcs[s] = { wasDown: false, started: true }; continue; }
    if (!m.started && g.marked.length) { g.marked.forEach((id) => ids.add(id)); why.push(`start-marked ${s}`); }
    svcs[s] = { wasDown: false, started: true };
  }
  const set = { services: svcs, startupPending: false };
  return ids.size ? { poke: true, why: why.join(', '), book_ids: [...ids].sort(), set } : { poke: false, set };
}
