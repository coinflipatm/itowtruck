/**
 * TowOS edge — shared logic for the Pages Functions under /api.
 *
 * Why this exists (2026-09-19, speed Phase 2): every dash tap paid a ~2.6s
 * Apps Script wake-up before any work happened, so even a cached dashInit
 * took 2.6s on the phone. This puts Cloudflare KV in front of the READ
 * calls: a hit answers from the edge in tens of milliseconds, a miss goes
 * to Apps Script once and is kept for a short TTL. WRITES always go to
 * Apps Script; when the server answers a Lot write with the fresh record
 * (25 v1.2 returns { detail, lot }), that record is written straight into
 * KV so the next read is fresh without another Google hop.
 *
 * Auth never moves to the edge. A cached read is served only to a key that
 * Apps Script has already accepted: the first request per key passes
 * through, and only an ok:true answer marks that key trusted (1h). An
 * invalid key gets ok:false from the server and never sees the cache.
 * dashInit is cached PER KEY because its payload carries me/canSettings.
 *
 * Invalidation is by generation: each cache group has gen:<group> in KV and
 * the gen is part of every cache key, so a write bumps one number and the
 * whole group is stale at once. /api/bust (bearer EDGE_SECRET) does the
 * same for Apps Script-side writes. KV is eventually consistent (~60s
 * across POPs); one operator on one phone sees his own writes immediately
 * because write-through lands the new record under the new gen.
 */

export const READ_FNS = {
  // fn: [group, ttlSeconds, perKey]
  // KV refuses expirationTtl under 60s (the put throws, silently, and the
  // entry is never written -- dashInit never hit until this was 60).
  dashInit:       ['board', 60, true],
  dashDay:        ['board', 60, false],
  dashShifts:     ['board', 90, false],
  dashApplicants: ['appl', 300, false],
  dashApplicant:  ['appl', 300, false],
  dashHired:      ['appl', 300, false],  // Worker-only (D1_FNS): hired applicants, for the crew card
  dashConfigList: ['config', 600, false],
  dashImpounds:   ['lot', 300, false],
  dashImpound:    ['lot', 300, false],
  dashAuction:    ['lot', 300, false],
  dashDisposals:  ['lot', 300, false],
  dashWalk:       ['lot', 300, false],
  dashUnits:      ['config', 600, false]   // Worker-only (D1_FNS); no Apps Script twin
};

export const GROUPS = ['board', 'appl', 'config', 'lot', 'auth'];

/** Which arg is the caller key. dashInit(k, force) is the one exception to "key last". */
const KEY_POS = { dashInit: 0 };

/** Which group(s) a write invalidates. Anything unknown bumps everything but auth. */
export function groupsForWrite(fn) {
  if (/Impound|Auction|Dispos|Walk/.test(fn)) return ['lot'];  // the board does not show the lot
  if (/Applicant|Hire/.test(fn)) return ['appl', 'board']; // a hire changes the roster
  if (/Config/.test(fn)) return ['config', 'board'];
  if (/Punch|Shift|Schedule|Exception|Driver|Alias/.test(fn)) return ['board'];
  return ['board', 'appl', 'config', 'lot'];   // a function this file has not met: assume the worst
}

export async function sha256(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
  return Array.from(new Uint8Array(buf)).map(b => ('0' + b.toString(16)).slice(-2)).join('');
}

export function keyOf(fn, args) {
  if (!Array.isArray(args) || !args.length) return '';
  const pos = KEY_POS.hasOwnProperty(fn) ? KEY_POS[fn] : args.length - 1;
  return args[pos] == null ? '' : String(args[pos]);
}

export function argsSansKey(fn, args) {
  if (!Array.isArray(args) || !args.length) return [];
  const pos = KEY_POS.hasOwnProperty(fn) ? KEY_POS[fn] : args.length - 1;
  return args.filter((_, i) => i !== pos);
}

/**
 * Current generation of a group. KV reads are cached at the POP for ~60s, so
 * right after a write the writer's own reads could still see the OLD gen and
 * hit a stale entry. The dash therefore sends back the gens it was last told
 * (egen=...), and the larger of the two wins: the writer is always current,
 * another device is at worst ~60s behind, and a made-up huge hint can only
 * cause misses, never a stale hit.
 */
export async function getGen(env, group, hints) {
  const v = await env.EDGE.get('gen:' + group);
  const kv = v || '0';
  const h = hints && hints[group] != null ? String(hints[group]) : '0';
  return (Number(h) > Number(kv)) ? h : kv;
}

export async function bumpGens(env, groups) {
  const out = {};
  for (const g of groups) {
    if (GROUPS.indexOf(g) < 0) continue;
    const next = String(Date.now());
    await env.EDGE.put('gen:' + g, next);
    out[g] = next;
  }
  return out;
}

export async function cacheKey(env, fn, args, keyHash, hints) {
  const spec = READ_FNS[fn];
  const gen = await getGen(env, spec[0], hints);
  const body = JSON.stringify(argsSansKey(fn, args));
  const h = await sha256(body);
  return 'c:' + spec[0] + ':' + gen + ':' + fn + ':' + h.slice(0, 24) + (spec[2] ? ':' + keyHash.slice(0, 24) : '');
}

export async function isTrusted(env, keyHash) {
  const gen = await getGen(env, 'auth');
  return !!(await env.EDGE.get('auth:' + gen + ':' + keyHash));
}

export async function markTrusted(env, keyHash) {
  const gen = await getGen(env, 'auth');
  await env.EDGE.put('auth:' + gen + ':' + keyHash, '1', { expirationTtl: 3600 });
}

/**
 * TowOS v2 (2026-10-03, Phase 1): the READ functions can be answered by the
 * D1-backed Worker instead of Apps Script. Opt-in per environment: set the
 * Pages variable TOWOS_D1_URL (the Worker's base URL) and reads in D1_FNS go
 * there first. Apps Script stays the authority: the Worker's answer is used
 * ONLY when it is HTTP 200, parses as JSON and says ok:true. Anything else
 * (network error, timeout, a stale mirror, an auth refusal, an unported edge
 * case) falls through to Apps Script exactly as before, so turning this on
 * can make a read faster but never wrong or unavailable. TOWOS_D1_SKIP is a
 * comma list of fns to keep on Apps Script while the parity harness is still
 * out on them. Remove TOWOS_D1_URL and the edge is byte-for-byte the old one.
 */
export const D1_FNS = ['dashInit', 'dashDay', 'dashShifts', 'dashConfigList', 'dashApplicants', 'dashApplicant', 'dashImpounds', 'dashImpound', 'dashAuction', 'dashDisposals', 'dashWalk', 'dashUnits', 'dashHired'];

/**
 * Phase 2 (2026-10-03): WRITES the Worker accepts. It validates against the mirror, patches D1 so
 * every read shows the change at once, answers in ~100 ms, and relays the identical call to Apps
 * Script in the background (the Sheet stays the record). Same rule as reads: the Worker's answer
 * is used only when it is 200 + JSON + ok:true, otherwise the write goes to Apps Script as before.
 * TOWOS_D1_WRITE_SKIP = comma list of fns to keep on Apps Script.
 */
export const D1_WRITE_FNS = ['dashClearScheduleDay', 'dashSetScheduleDay', 'dashSetScheduleWeek', 'dashSaveDriver', 'dashPunch'];

/** For D1_RELAY_HOLD_S after the edge hands a write to the Worker, a /api/bust for that group is the
 *  relay landing on Apps Script, not a punch: bump gens, but do not hold reads off D1 (D1 is ahead). */
export const D1_RELAY_HOLD_S = 90;

export async function markRelay(env, groups) {
  if (!env || !env.EDGE) return;
  await Promise.all((groups || []).map(function (g) {
    return env.EDGE.put('d1relay:' + g, String(Date.now()), { expirationTtl: D1_RELAY_HOLD_S }).catch(function () {});
  }));
}

export async function relayMarked(env, group) {
  if (!env || !env.EDGE) return false;
  try { return !!(await env.EDGE.get('d1relay:' + group)); } catch (e) { return false; }
}

export function d1WriteEligible(env, fn) {
  if (!env || !env.TOWOS_D1_URL) return false;
  if (D1_WRITE_FNS.indexOf(fn) < 0) return false;
  const skip = String(env.TOWOS_D1_WRITE_SKIP || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  return skip.indexOf(fn) < 0;
}

/**
 * Write hold: the mirror behind the Worker is ~1-2 minutes behind the Sheet,
 * so for D1_HOLD_S after a dash write every read in the groups that write
 * touched goes to Apps Script (the authority) instead of D1. Without this the
 * prewarm after a write would re-cache a D1 answer that predates the write
 * and the operator would watch his own correction "not take" for a minute.
 * SMS punches do not pass through the edge, so they are not covered: a
 * punch shows on the D1-served board up to one mirror cycle late.
 */
export const D1_HOLD_S = 180;

export async function holdD1(env, groups) {
  if (!env || !env.EDGE) return;
  await Promise.all((groups || []).map(function (g) {
    return env.EDGE.put('d1hold:' + g, String(Date.now()), { expirationTtl: D1_HOLD_S }).catch(function () {});
  }));
}

export async function d1Eligible(env, qs) {
  if (!env || !env.TOWOS_D1_URL) return false;
  const p = new URLSearchParams(qs);
  const fn = p.get('fn') || '';
  if (D1_FNS.indexOf(fn) < 0) return false;
  const skip = String(env.TOWOS_D1_SKIP || '').split(',').map(function (s) { return s.trim(); }).filter(Boolean);
  if (skip.indexOf(fn) >= 0) return false;
  // A forced dashInit (pull-to-refresh) is the operator asking for the authority.
  if (fn === 'dashInit') {
    try { const a = JSON.parse(p.get('args') || '[]'); if (a.length > 1 && (a[1] === true || String(a[1]) === '1')) return false; } catch (e) {}
  }
  const spec = READ_FNS[fn];
  if (spec && env.EDGE) {
    try { if (await env.EDGE.get('d1hold:' + spec[0])) return false; } catch (e) { /* KV trouble: use D1 as configured */ }
  }
  return true;
}

async function fetchText(url, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { redirect: 'follow', signal: ctl.signal, headers: { 'accept': 'application/json,text/plain' } });
    const text = await r.text();
    return { status: r.status, text };
  } finally {
    clearTimeout(timer);
  }
}

/** The D1 Worker's answer if it is a clean ok:true, else null (caller falls back). */
export async function upstreamD1(env, qs) {
  try {
    const r = await fetchText(String(env.TOWOS_D1_URL).replace(/\/$/, '') + '/api?' + qs, 8000);
    if (r.status !== 200) return null;
    let o = null;
    try { o = JSON.parse(r.text); } catch (e) { return null; }
    if (!o || typeof o !== 'object' || o.ok !== true) return null;
    o.src = 'd1';
    return { status: 200, text: JSON.stringify(o) };
  } catch (e) {
    return null;
  }
}

/** Apps Script, with the same query string the dash has always sent. 25s cap. D1 first when eligible (reads and the Phase 2 writes). */
export async function upstream(env, qs) {
  const fn = new URLSearchParams(qs).get('fn') || '';
  if (await d1Eligible(env, qs)) {
    const d1 = await upstreamD1(env, qs);
    if (d1) return d1;
  } else if (d1WriteEligible(env, fn)) {
    const d1 = await upstreamD1(env, qs);
    if (d1) { await markRelay(env, groupsForWrite(fn)); return d1; }
  }
  return fetchText(env.TOWOS_API_URL + '?' + qs, 25000);
}

export function json(obj, status, extraHeaders) {
  const h = Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, extraHeaders || {});
  return new Response(JSON.stringify(obj), { status: status || 200, headers: h });
}

/**
 * Write-through after a Lot write: 25 v1.2 answers with { detail, lot }.
 * Bump the lot gen first so every older entry is dead, then store the two
 * fresh payloads under the new gen, so the next tap is a hit AND current.
 */
export async function writeThroughLot(env, data) {
  if (!data) return false;
  if (data.auction && data.auction.auction && data.auction.vehicles) return writeThroughAuction(env, data.auction);
  if (data.disposals && data.disposals.stages) return writeThroughView(env, 'dashDisposals', data.disposals);
  if (data.walk && data.walk.rows) return writeThroughView(env, 'dashWalk', data.walk);
  if (!data.detail || !data.lot) return false;
  const gens = await bumpGens(env, ['lot']);
  const gen = gens.lot;
  const lotSpec = READ_FNS.dashImpounds, detSpec = READ_FNS.dashImpound;
  const hLot = await sha256(JSON.stringify([]));
  const hDet = await sha256(JSON.stringify([String(data.detail.id)]));
  const now = Date.now();
  await env.EDGE.put('c:lot:' + gen + ':dashImpounds:' + hLot.slice(0, 24), JSON.stringify({ ok: true, data: data.lot, at: now }), { expirationTtl: lotSpec[1] });
  await env.EDGE.put('c:lot:' + gen + ':dashImpound:' + hDet.slice(0, 24), JSON.stringify({ ok: true, data: data.detail, at: now }), { expirationTtl: detSpec[1] });
  return gens;   // truthy: the new gens, for the caller to carry forward
}

/**
 * An auction write (29 v1.0) answers with the whole redrawn screen. Store it
 * under the new lot gen as the answer to dashAuction('') so the dash's own
 * refetch is a HIT instead of a 15s rebuild on a busy morning -- which is
 * what killed the screen mid-auction on 9/22. The lot list itself is left to
 * the prewarm; the auction is the thing on screen.
 */
export async function writeThroughAuction(env, view) { return writeThroughView(env, 'dashAuction', view, ['']); }

/** Generic: a write that answers with a whole read-screen stores it as that read's next answer under the new lot gen. */
export async function writeThroughView(env, fn, view, argsSans) {
  const gens = await bumpGens(env, ['lot']);
  const h = await sha256(JSON.stringify(argsSans || []));
  await env.EDGE.put('c:lot:' + gens.lot + ':' + fn + ':' + h.slice(0, 24), JSON.stringify({ ok: true, data: view, at: Date.now() }), { expirationTtl: READ_FNS[fn][1] });
  return gens;
}
