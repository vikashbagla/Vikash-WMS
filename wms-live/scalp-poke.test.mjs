// scalp-poke.test.mjs — the level-aware poke decision (mig 114). Run: node wms-live/scalp-poke.test.mjs
import { decidePoke, bookPokeState, PARKED_RETRY_MS, decideOldPaperPoke } from './scalp-poke.js';
let pass=0, fail=0;
const T=(n,f)=>{ try{ f(); console.log('PASS  '+n); pass++; }catch(e){ console.error('FAIL  '+n+'\n      '+e.message); fail++; } };
const eq=(a,b,m)=>{ if(a!==b) throw new Error((m||'')+' expected '+JSON.stringify(b)+' got '+JSON.stringify(a)); };
const CD=3000, HRS=true;
const longSt=(o={})=>({ levelAware:true, direction:'long', bandLo:300, bandHi:360, trigger:340, firstEntry:false, lastCrossKey:null, lastFirstPokeMs:0, threshold:1, lastPokePrice:null, ...o });
const shortSt=(o={})=>longSt({ direction:'short', bandLo:22000, bandHi:25000, trigger:24000, ...o });

T('out-of-hours never pokes', ()=>{ eq(decidePoke(longSt(), 340, 1e6, CD, false).poke, false); });

T('long: price ABOVE trigger does not poke', ()=>{ eq(decidePoke(longSt({trigger:340}), 342, 1e6, CD, HRS).poke, false); });
T('long: price crosses DOWN to trigger -> poke (level-cross)', ()=>{ const d=decidePoke(longSt({trigger:340}), 340, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'level-cross'); eq(d.set.lastCrossKey,'340@'); });
T('long: de-dupe — same trigger+epoch already poked -> no poke', ()=>{ eq(decidePoke(longSt({trigger:340,lastCrossKey:'340@'}), 339, 1e6, CD, HRS).poke, false); });
T('long: trigger moved (new level) -> pokes again on cross', ()=>{ const d=decidePoke(longSt({trigger:338,lastCrossKey:'340@'}), 338, 1e6, CD, HRS); eq(d.poke,true); eq(d.set.lastCrossKey,'338@'); });
T('ARM EPOCH advances (cap raised) -> re-pokes the SAME level', ()=>{ const d=decidePoke(longSt({trigger:340,lastCrossKey:'340@100',armEpoch:200}), 339, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'level-cross'); eq(d.set.lastCrossKey,'340@200'); });
T('ARM EPOCH unchanged -> stays de-duped (no poke-spam)', ()=>{ eq(decidePoke(longSt({trigger:340,lastCrossKey:'340@100',armEpoch:100}), 339, 1e6, CD, HRS).poke, false); });

T('short: price crosses UP to trigger -> poke', ()=>{ const d=decidePoke(shortSt({trigger:24000}), 24000, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'level-cross'); });
T('short: price below trigger -> no poke', ()=>{ eq(decidePoke(shortSt({trigger:24000}), 23950, 1e6, CD, HRS).poke, false); });

// --- TARGET-CROSS (mig 116): paper exit poke; opposite side to entry; NOT band-gated ---
T('long target: price crosses UP to target -> poke', ()=>{ const d=decidePoke(longSt({target:350,trigger:340}), 350, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'target-cross'); eq(d.set.lastCrossTarget,350); });
T('long target: de-dupe same target -> no poke', ()=>{ eq(decidePoke(longSt({target:350,lastCrossTarget:350,trigger:340}), 351, 1e6, CD, HRS).poke, false); });
T('long target: next rung target -> pokes again', ()=>{ const d=decidePoke(longSt({target:352,lastCrossTarget:350,trigger:340}), 352, 1e6, CD, HRS); eq(d.poke,true); eq(d.set.lastCrossTarget,352); });
T('short target: price crosses DOWN to target -> poke', ()=>{ const d=decidePoke(shortSt({target:23900,trigger:24000}), 23900, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'target-cross'); });
T('target poke fires ABOVE band (not band-gated)', ()=>{ const d=decidePoke(longSt({target:350,trigger:340}), 365, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'target-cross'); });
T('target below current for a long -> no target poke (falls through)', ()=>{ const d=decidePoke(longSt({target:350,trigger:340}), 345, 1e6, CD, HRS); eq(d.why!=='target-cross', true); });
T('no target set -> entry logic unaffected', ()=>{ const d=decidePoke(longSt({trigger:340}), 340, 1e6, CD, HRS); eq(d.why,'level-cross'); });

T('band gate: below band -> no poke', ()=>{ eq(decidePoke(longSt({trigger:340}), 299, 1e6, CD, HRS).poke, false); });
T('band gate: above band -> no poke', ()=>{ eq(decidePoke(longSt({trigger:340}), 361, 1e6, CD, HRS).poke, false); });

T('first-entry: pokes on an in-band tick', ()=>{ const d=decidePoke(longSt({firstEntry:true,trigger:null}), 330, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'first-entry'); eq(d.set.lastFirstPokeMs,1e6); });
T('first-entry: cooldown suppresses a rapid repeat', ()=>{ eq(decidePoke(longSt({firstEntry:true,trigger:null,lastFirstPokeMs:1e6-1000}), 330, 1e6, CD, HRS).poke, false); });
T('first-entry: pokes again after the cooldown', ()=>{ eq(decidePoke(longSt({firstEntry:true,trigger:null,lastFirstPokeMs:1e6-4000}), 330, 1e6, CD, HRS).poke, true); });

T('no trigger + not first-entry -> no poke', ()=>{ eq(decidePoke(longSt({trigger:null}), 330, 1e6, CD, HRS).poke, false); });

// --- RE-ARM CROSS (mig 121): flat book gets a rearm level; driver just watches it ---
T('long flat: price crosses UP to rearm (arm+2E) -> poke', ()=>{ const d=decidePoke(longSt({rearm:344,trigger:340}), 344, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'rearm-cross'); eq(d.set.lastCrossRearm,'344@'); });
T('long flat: price below rearm -> no poke', ()=>{ eq(decidePoke(longSt({rearm:344,trigger:340}), 343, 1e6, CD, HRS).poke, false); });
T('long HOLDING (rearm null) -> never rearm-pokes', ()=>{ eq(decidePoke(longSt({rearm:null,trigger:340}), 344, 1e6, CD, HRS).poke, false); });
T('long flat: de-dupe same rearm level+epoch -> no repoke', ()=>{ eq(decidePoke(longSt({rearm:344,lastCrossRearm:'344@',trigger:340}), 346, 1e6, CD, HRS).poke, false); });
T('long flat: rearm moved (engine ratcheted) -> pokes again', ()=>{ const d=decidePoke(longSt({rearm:346,lastCrossRearm:'344@',trigger:340}), 346, 1e6, CD, HRS); eq(d.poke,true); eq(d.set.lastCrossRearm,'346@'); });
T('MANUAL POKE: arm epoch bumped (dashboard button) -> re-pokes the SAME rearm level', ()=>{ const d=decidePoke(longSt({rearm:344,armEpoch:200,lastCrossRearm:'344@100',trigger:340}), 344, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'rearm-cross'); eq(d.set.lastCrossRearm,'344@200'); });
T('short flat: price crosses DOWN to rearm (arm-2E) -> poke', ()=>{ const d=decidePoke(shortSt({rearm:23750,trigger:24000}), 23750, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'rearm-cross'); });
T('short flat: price above rearm -> no poke', ()=>{ eq(decidePoke(shortSt({rearm:23750,trigger:24000}), 23800, 1e6, CD, HRS).poke, false); });
T('rearm respects band gate (below band -> no poke)', ()=>{ eq(decidePoke(longSt({rearm:344,trigger:340}), 299, 1e6, CD, HRS).why, 'below-band'); });
T('no rearm + not first-entry -> falls through (no poke)', ()=>{ eq(decidePoke(longSt({rearm:null,trigger:340}), 341, 1e6, CD, HRS).poke, false); });
T('entry level-cross still wins over rearm when price is at the arm', ()=>{ const d=decidePoke(longSt({rearm:344,trigger:340}), 340, 1e6, CD, HRS); eq(d.why,'level-cross'); });

T('legacy (no band): pokes on a move >= threshold', ()=>{ const d=decidePoke({levelAware:false,threshold:5,lastPokePrice:100}, 106, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'legacy-move'); eq(d.set.lastPokePrice,106); });
T('legacy: no poke on a small move', ()=>{ eq(decidePoke({levelAware:false,threshold:5,lastPokePrice:100}, 102, 1e6, CD, HRS).poke, false); });

// --- PARKED-NEAR (09-Dec-2026, Scalp S10): a take-profit parked for "price range" retried when price nears it ---
T('long parked: price reaches parkedNear (target − interval) -> poke parked-near', ()=>{ const d=decidePoke(longSt({parkedNear:368}), 368, 1e6, CD, HRS); eq(d.poke,true); eq(d.why,'parked-near'); eq(d.set.lastParkedLevel,368); });
T('long parked: fires above the entry band (not band-gated)', ()=>{ eq(decidePoke(longSt({parkedNear:368}), 370, 1e6, CD, HRS).why, 'parked-near'); });
T('long parked: price still below parkedNear -> no parked poke', ()=>{ eq(decidePoke(longSt({parkedNear:368}), 359, 1e6, CD, HRS).why!=='parked-near', true); });
T('long parked: same level within 5 min -> no repeat', ()=>{ eq(decidePoke(longSt({parkedNear:368,lastParkedLevel:368,lastParkedMs:1e6}), 369, 1e6+60_000, CD, HRS).why!=='parked-near', true); });
T('long parked: same level after 5 min, price still near -> retried', ()=>{ eq(decidePoke(longSt({parkedNear:368,lastParkedLevel:368,lastParkedMs:1e6}), 369, 1e6+PARKED_RETRY_MS, CD, HRS).why, 'parked-near'); });
T('long parked: a new parked level -> pokes at once', ()=>{ eq(decidePoke(longSt({parkedNear:366,lastParkedLevel:368,lastParkedMs:1e6}), 367, 1e6+1000, CD, HRS).why, 'parked-near'); });
T('short parked: price falls to parkedNear -> poke', ()=>{ eq(decidePoke(shortSt({parkedNear:21500}), 21480, 1e6, CD, HRS).why, 'parked-near'); });
T('parked: out of hours -> never', ()=>{ eq(decidePoke(longSt({parkedNear:368}), 370, 1e6, CD, false).poke, false); });
T('bookPokeState: parkedNear for live books only', ()=>{ eq(bookPokeState({book_id:'b',mode:'live',parked_near:'368'}).parkedNear, 368); eq(bookPokeState({book_id:'b',mode:'paper',parked_near:'368'}).parkedNear, null); eq(bookPokeState({book_id:'b',mode:'live',parked_near:null}).parkedNear, null); });

// --- ROLL DAY, PAPER: old-contract targets watched at the old contract's price (§3.8 1.2, mig 203, 09-Dec-2026) ---
const paperOld=(o={})=>({ mode:'paper', direction:'long', oldSymbol:'MCX:X26NOVFUT', oldTarget:150000, lastOldTarget:null, ...o });
T('paper old: old price reaches the old target -> poke once', ()=>{ const d=decideOldPaperPoke(paperOld(), 150000, true); eq(d.poke,true); eq(d.set.lastOldTarget,150000); });
T('paper old: de-duped on the same target', ()=>{ eq(decideOldPaperPoke(paperOld({lastOldTarget:150000}), 150500, true).poke, false); });
T('paper old: next old target re-arms', ()=>{ eq(decideOldPaperPoke(paperOld({oldTarget:151000,lastOldTarget:150000}), 151000, true).poke, true); });
T('paper old: below target -> no poke', ()=>{ eq(decideOldPaperPoke(paperOld(), 149999, true).poke, false); });
T('paper old: short book exits down', ()=>{ eq(decideOldPaperPoke(paperOld({direction:'short',oldTarget:140000}), 139900, true).poke, true); });
T('paper old: live book never (its take-profits rest at the broker)', ()=>{ eq(decideOldPaperPoke(paperOld({mode:'live'}), 150000, true).poke, false); });
T('paper old: out of hours / no price -> never', ()=>{ eq(decideOldPaperPoke(paperOld(), 150000, false).poke, false); eq(decideOldPaperPoke(paperOld(), undefined, true).poke, false); });
T('bookPokeState: paper_old read for paper books only', ()=>{ const b={book_id:'b',mode:'paper',paper_old:{symbol:'MCX:X26NOVFUT',target:'150000'}}; eq(bookPokeState(b).oldSymbol,'MCX:X26NOVFUT'); eq(bookPokeState(b).oldTarget,150000); eq(bookPokeState({...b,mode:'live'}).oldSymbol,null); eq(bookPokeState({book_id:'b',mode:'paper',paper_old:null}).oldTarget,null); });

console.log('\n  Passed: '+pass+'\n  Failed: '+fail);
if (fail) process.exit(1);
