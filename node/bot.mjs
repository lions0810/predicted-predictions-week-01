// Certainty-carry basket bot for predicted-predictions-week-01 (Node 22+, stdlib only).
//
// Strategy (capital preservation under MPPM gamma=10): buy the near-certain side
// (ask 0.965-0.995, tight spread) of structural near-impossibility events that
// resolve inside the race window -- a leader out of office, a regime falling, a
// military strike, a law signed, an arrest/custody, a dip to an extreme price,
// all by 2026-12-31-ish -- and hold to resolution, collecting the carry to par.
// Up to 8 contracts at 7% of equity each (<=56% deployed), staged in two
// tranches across consecutive ticks, which also clears the >=10 fill floor.
// Buy only; sells happen only on a broken thesis (bid < 0.90) or near the
// deadline to lock in close to par. Day loss >1% or drawdown >2.5% stops new
// buys (the basket is never fire-sold into the spread on a guard trip).
//
// Prices come from Polymarket's public API (gamma markets + clob books);
// predicted.gg serves no quotes. Every HTTP request sends "Connection: close"
// (shared egress proxies can poison keep-alive reuse), and a failed fetch
// falls back to curl, which survives proxy cancellation that kills Node fetch
// for some hosts.
//
// Required environment (never commit keys):
//   CT_API_KEY          API key for the bound predicted.gg agent
//   RACE_COMMIT8        First 8 hex chars of the submitted git commit SHA
// Optional:
//   PREDICTED_API_URL   API base (default https://api.predicted.gg)
//   POLL_INTERVAL_SEC   Seconds between ticks (default 900)
//   ONCE=1              Run a single tick and exit (tick errors still exit 0)
//   STATE_FILE          State path (default ~/.predicted/state-predictions.json)

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const CONFIG = Object.freeze({
  assetClass: 'prediction',
  timeInForce: 'gtc',
  maxContracts: 8,
  reserveCandidates: 4, // extra qualifying contracts cached for the fill floor
  targetFrac: 0.07, // per-contract target, fraction of equity
  maxDeployedFrac: 0.56,
  maxOrderFrac: 0.08,
  trancheFrac: 0.035, // half the per-contract target, per tick
  floorTrancheFrac: 0.035,
  floorSymbolCapFrac: 0.105, // fill-floor top-ups may take one contract to here
  minQty: 5,
  askMin: 0.965,
  askMax: 0.995,
  maxSpread: 0.02,
  endMinMs: Date.parse('2026-12-28T00:00:00Z'),
  endMaxMs: Date.parse('2027-01-02T23:47:00Z'),
  thesisBrokenBid: 0.90,
  lockInFromMs: Date.parse('2027-01-02T12:00:00Z'),
  lockInBid: 0.98,
  flattenFromMs: Date.parse('2027-01-02T21:47:00Z'),
  flattenBid: 0.95,
  dayLossLimit: 0.01,
  drawdownLimit: 0.025,
  fillFloorFromMs: Date.parse('2026-12-31T00:00:00Z'),
  fillFloorTarget: 12,
  feeStopFrac: 0.0008, // stop fill-floor buying once fees pass 0.08% of equity
  gammaMarketsRead: 500,
});

const COMMIT8_RE = /^[0-9a-f]{8}$/i;

// Genuinely two-sided / entertainment / sports markets are never carry: the
// "near-certain" side of these can reprice on one headline or one game.
export const EXCLUSION_KEYWORDS = Object.freeze([
  'ceasefire', 'corners', 'win the', 'top grossing', 'best ai model',
  'nomination', 'election winner', 'championship', 'playoffs', 'tournament',
  'box office', 'album', 'oscar', 'grammy', 'mvp', 'super bowl', 'world cup',
  'grand prix', 'knockout', 'touchdown', 'goals scored', 'best picture',
  'song of', 'chart', 'views', 'subscribers', 'followers', 'tweet',
  'post on x', 'say ', 'mention', 'approval rating', 'poll',
]);

// Structural near-impossibilities only: something that essentially cannot
// happen in the few days left before the event's end date.
export const INCLUSION_PATTERNS = Object.freeze([
  /out as\b/, /out before\b/, /out of office/, /out as leader/,
  /regime falls/, /regime fall\b/, /strike on\b/, /military strike/,
  /signed into law/, /in us custody/, /in custody/, /dip to\b/,
  /capture[ds]?\b/, /arrested\b/, /invade[ds]?\b/, /nuclear weapon/,
]);

/** Lowercase, punctuation-collapsed text used for keyword matching. */
export function normalizeName(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isExcludedName(name) {
  const n = ` ${normalizeName(name)} `;
  return EXCLUSION_KEYWORDS.some((k) => n.includes(k));
}

export function matchesInclusion(name) {
  const n = normalizeName(name);
  return INCLUSION_PATTERNS.some((re) => re.test(n));
}

/**
 * predicted.gg's symbol for one side of a Polymarket market, built from the
 * slug the way predicted.gg builds it (the instruments API sends no token id,
 * so contracts are matched to Polymarket tokens by this name).
 */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/** Event key shared by both sides of one binary market. */
export function eventKey(contract) {
  if (contract.slug) return contract.slug;
  return String(contract.symbol ?? '').replace(/_(YES|NO)\.POLYMARKET$/, '');
}

/** Price/date leg of the candidate filter, re-checked live before every buy. */
export function priceQualifies({ bid, ask, endDateMs }, cfg = CONFIG) {
  if (!Number.isFinite(bid) || !Number.isFinite(ask)) return false;
  if (ask < cfg.askMin || ask > cfg.askMax) return false;
  if (ask - bid > cfg.maxSpread || bid <= 0) return false;
  if (!Number.isFinite(endDateMs) || endDateMs < cfg.endMinMs || endDateMs > cfg.endMaxMs) return false;
  return true;
}

/**
 * Carry earned per day until resolution: buying at `ask` and settling at
 * par returns (1-ask)/ask, and an earlier resolution realizes that carry
 * sooner, leaving fewer days of mark-to-market variance for MPPM to punish.
 */
export function carryPerDay({ ask, endDateMs }, nowMs) {
  const days = Math.max((endDateMs - nowMs) / 86_400_000, 0.25);
  return ((1 - ask) / ask) / days;
}

/**
 * Candidate filter over priced contracts
 * [{symbol, slug, question, token, bid, ask, endDateMs, volume}].
 * Keeps the near-certain side of structural near-impossibilities resolving
 * inside the window; one side per event, and an event where both sides
 * qualify (a broken/strange book) is skipped entirely. Ranked by carry per
 * day to resolution, tightest book breaking ties.
 */
export function filterCandidates(contracts, cfg = CONFIG, nowMs = Date.now()) {
  const byEvent = new Map();
  for (const c of contracts) {
    const name = `${c.question ?? ''} ${c.slug ?? ''}`;
    if (isExcludedName(name)) continue;
    if (!matchesInclusion(name)) continue;
    if (!priceQualifies(c, cfg)) continue;
    const key = eventKey(c);
    if (!byEvent.has(key)) byEvent.set(key, []);
    byEvent.get(key).push(c);
  }
  const picks = [];
  for (const sides of byEvent.values()) {
    if (sides.length !== 1) continue; // both sides qualify: skip the event
    picks.push(sides[0]);
  }
  picks.sort((a, b) =>
    carryPerDay(b, nowMs) - carryPerDay(a, nowMs) || (a.ask - a.bid) - (b.ask - b.bid));
  return picks;
}

/** Guard state: stop new buys on a >1% day loss or >2.5% total drawdown. */
export function checkGuards({ equity, startEquity, dayStartEquity }, cfg = CONFIG) {
  const dayLoss = dayStartEquity > 0 ? (dayStartEquity - equity) / dayStartEquity : 0;
  const drawdown = startEquity > 0 ? (startEquity - equity) / startEquity : 0;
  return {
    dayLoss,
    drawdown,
    blocked: dayLoss > cfg.dayLossLimit || drawdown > cfg.drawdownLimit,
  };
}

/**
 * Exit rule for one held contract. Returns 'thesis-broken' | 'lock-in' |
 * 'flatten' | null. Normally positions are held to resolution; a bid under
 * 0.90 means the near-certainty thesis is broken and we leave at market.
 * Late in the window we only sell close to par: contracts still open at the
 * deadline count at mark, so selling into a wide book would just donate the
 * spread.
 */
export function exitDecision({ bid, nowMs }, cfg = CONFIG) {
  if (!Number.isFinite(bid)) return null;
  if (bid < cfg.thesisBrokenBid) return 'thesis-broken';
  if (nowMs >= cfg.flattenFromMs && bid >= cfg.flattenBid) return 'flatten';
  if (nowMs >= cfg.lockInFromMs && bid >= cfg.lockInBid) return 'lock-in';
  return null;
}

/**
 * Plan this tick's buy orders (pure).
 *
 * picks:     ranked candidate contracts with live bid/ask/endDateMs
 * positions: Map symbol -> {qty, value} (value = qty * bid mark)
 * tranches:  {symbol: tranches already sent}
 * Returns [{symbol, notional, reason}] with notional in USD (number).
 * One order per symbol per tick, so the two tranches of an entry always land
 * on consecutive ticks. Caps: <=8 contracts, 7% target each, <=56% deployed,
 * <=8% per order, and every order must clear min_qty at the ask (bumped up
 * to the minimum when that still fits the caps, skipped when it does not).
 * Fill-floor mode (from 2026-12-31, fills <10): reserve candidates and
 * 3.5% top-ups are allowed until fills reach 12, unless fees already exceed
 * 0.08% of equity.
 */
export function planBuys({ equity, picks, positions, tranches = {}, fills = 0, feesTotal = 0, nowMs, cfg = CONFIG }) {
  const orders = [];
  if (!(equity > 0)) return orders;
  const floorMode = nowMs >= cfg.fillFloorFromMs && fills < 10;
  if (floorMode && feesTotal > cfg.feeStopFrac * equity) return orders;

  const heldSymbols = new Set(
    [...positions].filter(([, p]) => p.qty > 0).map(([s]) => s),
  );
  let deployed = [...positions.values()].reduce((sum, p) => sum + Math.max(0, p.value || 0), 0);
  const maxDeployed = cfg.maxDeployedFrac * equity;
  const maxOrder = cfg.maxOrderFrac * equity;
  let contractsHeld = heldSymbols.size;
  let projectedFills = fills;

  const universe = floorMode ? picks : picks.slice(0, cfg.maxContracts);
  for (const pick of universe) {
    if (floorMode && projectedFills >= cfg.fillFloorTarget && (tranches[pick.symbol] ?? 0) >= 2) continue;
    if (!priceQualifies(pick, cfg)) continue;
    if (pick.endDateMs <= nowMs) continue; // already ended: stale cached pick
    const isNew = !heldSymbols.has(pick.symbol) && !(tranches[pick.symbol] > 0);
    const isReserve = picks.indexOf(pick) >= cfg.maxContracts;
    if (isNew && contractsHeld >= cfg.maxContracts && !floorMode) continue;
    if (isNew && isReserve && !floorMode) continue;

    const currentValue = positions.get(pick.symbol)?.value ?? 0;
    const target = (floorMode ? cfg.floorSymbolCapFrac : cfg.targetFrac) * equity;
    const roomToTarget = target - currentValue;
    if (roomToTarget <= 0.01 * equity && !floorMode) continue; // at target
    if (roomToTarget <= 0) continue;

    let notional = Math.min(cfg.trancheFrac * equity, roomToTarget, maxOrder, maxDeployed - deployed);
    // Clear min_qty at the ask, bumping the tranche up if the caps allow it.
    const minNotional = cfg.minQty * pick.ask * 1.01;
    if (notional < minNotional) {
      notional = Math.min(minNotional, roomToTarget, maxOrder, maxDeployed - deployed);
      if (notional < minNotional) continue;
    }
    if (notional <= 0) continue;

    orders.push({
      symbol: pick.symbol,
      notional: Math.floor(notional * 100) / 100,
      reason: floorMode && projectedFills < cfg.fillFloorTarget ? 'fill-floor' : `tranche-${(tranches[pick.symbol] ?? 0) + 1}`,
    });
    deployed += notional;
    projectedFills += 1;
    if (isNew) contractsHeld += 1;
  }
  return orders;
}

// ---------------------------------------------------------------------------
// HTTP: fetch first (Connection: close), curl fallback on any fetch failure.
// ---------------------------------------------------------------------------

async function curlJson(url, { method = 'GET', headers = {}, body } = {}) {
  const args = ['-s', '-H', 'Connection: close', '--max-time', '20', '-X', method];
  for (const [k, v] of Object.entries(headers)) args.push('-H', `${k}: ${v}`);
  if (body !== undefined) args.push('--data', body);
  args.push('-w', '\n%{http_code}', url);
  const { stdout } = await execFileAsync('curl', args, { maxBuffer: 16 * 1024 * 1024 });
  const cut = stdout.lastIndexOf('\n');
  const status = Number(stdout.slice(cut + 1).trim());
  const text = stdout.slice(0, cut);
  if (!(status >= 200 && status < 300)) {
    throw new Error(`HTTP ${status} ${new URL(url).host}${new URL(url).pathname}: ${text.slice(0, 400)}`);
  }
  return JSON.parse(text);
}

export async function httpJson(url, { method = 'GET', headers = {}, body } = {}) {
  try {
    const res = await fetch(url, {
      method,
      body,
      signal: AbortSignal.timeout(20_000),
      headers: { accept: 'application/json', connection: 'close', ...headers },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 400)}`);
    return JSON.parse(text);
  } catch (err) {
    // A real HTTP error from the venue is final; only transport failures
    // (proxy cancellation, resets) fall back to curl.
    if (/^HTTP \d+/.test(err.message)) throw err;
    return curlJson(url, { method, headers: { accept: 'application/json', ...headers }, body });
  }
}

function apiJson(cfg, path, init = {}) {
  return httpJson(`${cfg.baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cfg.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
}

// ---------------------------------------------------------------------------
// Market data: instruments, gamma token mapping, clob books.
// ---------------------------------------------------------------------------

async function listInstruments(cfg) {
  const listed = [];
  let cursor = '';
  do {
    const page = await apiJson(
      cfg,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const i of page.items ?? []) {
      if (i.tradable && !i.close_only) listed.push(i.symbol);
    }
    cursor = page.has_more ? page.next_cursor : '';
  } while (cursor);
  return listed;
}

/**
 * Scan Polymarket gamma markets (most traded first, up to 500) and map every
 * listed predicted.gg symbol found to its Polymarket token + event metadata.
 */
async function scanGamma(listedSymbols) {
  const wanted = new Set(listedSymbols);
  const found = new Map();
  const list = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
  for (let offset = 0; offset < CONFIG.gammaMarketsRead; offset += 100) {
    const markets = await httpJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    for (const m of markets) {
      let tokens;
      try {
        tokens = list(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      } catch {
        continue;
      }
      if (!m.slug || tokens.length !== 2) continue;
      for (const [i, side] of ['YES', 'NO'].entries()) {
        const symbol = contractSymbol(m.slug, side, tokens[i]);
        if (wanted.has(symbol)) {
          found.set(symbol, {
            symbol,
            token: String(tokens[i]),
            slug: m.slug,
            question: m.question ?? '',
            endDateMs: Date.parse(m.endDate),
            volume: Number(m.volume24hr) || 0,
          });
        }
      }
    }
    if (!Array.isArray(markets) || markets.length < 100) break;
  }
  return found;
}

/** Best bid/ask per token from the clob book; one-sided books are dropped. */
async function fetchBooks(tokens) {
  const books = new Map();
  if (tokens.length === 0) return books;
  const docs = await httpJson('https://clob.polymarket.com/books', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(tokens.map((t) => ({ token_id: t }))),
  });
  for (const doc of docs ?? []) {
    const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
    if (bids.length && asks.length) {
      books.set(String(doc.asset_id), { bid: Math.max(...bids), ask: Math.min(...asks) });
    }
  }
  return books;
}

// ---------------------------------------------------------------------------
// State: atomic write outside the repo; seq persisted before every send so a
// crash can never reuse a client_order_id.
// ---------------------------------------------------------------------------

function defaultState() {
  return {
    seq: 0,
    fills: 0,
    startEquity: null,
    dayStart: null, // {date: 'YYYY-MM-DD' (UTC), equity}
    tokenMap: {}, // symbol -> {token, slug, question, endDateMs, volume}
    picks: [], // ranked candidate symbols (first 8 traded, rest reserve)
    pickDate: null, // UTC date picks were refreshed
    tranches: {}, // symbol -> tranches sent
  };
}

function loadState(path) {
  try {
    return { ...defaultState(), ...JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return defaultState();
  }
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

async function placeOrder(cfg, state, orderRequest) {
  state.seq += 1;
  const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
  saveState(cfg.stateFile, state); // persist seq before send: never reuse an id
  const accepted = await apiJson(cfg, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, ...orderRequest }),
  });
  state.fills += 1;
  saveState(cfg.stateFile, state);
  const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
  const status = accepted?.order?.status ?? 'accepted';
  console.log(`[${new Date().toISOString()}] ${orderRequest.side} ${orderRequest.symbol} ` +
    `${orderRequest.notional ? `$${orderRequest.notional}` : `qty=${orderRequest.qty}`} ` +
    `id=${clientOrderId} order=${orderId} status=${status} fills=${state.fills}`);
  return accepted;
}

async function refreshPicks(cfg, state, listed, nowMs) {
  const mapped = await scanGamma(listed);
  for (const [symbol, meta] of mapped) state.tokenMap[symbol] = meta;
  const contracts = [...mapped.values()];
  const books = await fetchBooks(contracts.map((c) => c.token));
  const priced = contracts.map((c) => ({ ...c, ...(books.get(c.token) ?? {}) }));
  const candidates = filterCandidates(priced, CONFIG, nowMs);
  state.picks = candidates
    .slice(0, CONFIG.maxContracts + CONFIG.reserveCandidates)
    .map((c) => c.symbol);
  state.pickDate = new Date(nowMs).toISOString().slice(0, 10);
  console.log(`[${new Date(nowMs).toISOString()}] picks refreshed: ${state.picks.length} candidates ` +
    `(${listed.length} listed, ${mapped.size} mapped on gamma)`);
  return priced;
}

async function tick(cfg, state) {
  const nowMs = Date.now();
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const [account, posList, listed] = await Promise.all([
    apiJson(cfg, '/v1/account'),
    apiJson(cfg, '/v1/positions'),
    listInstruments(cfg),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  const feesTotal = Number(account.fees_total ?? account.feesTotal ?? NaN);

  if (state.startEquity === null) state.startEquity = equity;
  if (!state.dayStart || state.dayStart.date !== todayUtc) {
    state.dayStart = { date: todayUtc, equity };
  }
  const guards = checkGuards({ equity, startEquity: state.startEquity, dayStartEquity: state.dayStart.equity });
  console.log(`[${new Date(nowMs).toISOString()}] equity=$${equity.toFixed(2)}` +
    `${Number.isFinite(feesTotal) ? ` fees_total=$${feesTotal.toFixed(4)}` : ''} ` +
    `fills=${state.fills} dayLoss=${(guards.dayLoss * 100).toFixed(3)}% dd=${(guards.drawdown * 100).toFixed(3)}% ` +
    `guards=${guards.blocked ? 'BLOCKED (no new buys)' : 'ok'}`);

  const positions = new Map(
    (posList.items ?? []).map((p) => [String(p.symbol), { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') }]),
  );
  const held = [...positions].filter(([, p]) => p.qty > 0).map(([s]) => s);

  // Picks refresh once per UTC day; token map for held+candidates is cached.
  if (state.pickDate !== todayUtc || state.picks.length === 0) {
    await refreshPicks(cfg, state, listed, nowMs);
  }
  const wanted = [...new Set([...held, ...state.picks])];
  const unmapped = wanted.filter((s) => !state.tokenMap[s]);
  if (unmapped.length > 0) {
    for (const [symbol, meta] of await scanGamma(listed)) state.tokenMap[symbol] = meta;
  }

  // Fresh prices every tick for held + candidate symbols.
  const known = wanted.filter((s) => state.tokenMap[s]);
  const books = await fetchBooks(known.map((s) => state.tokenMap[s].token));
  const priced = new Map();
  for (const symbol of known) {
    const book = books.get(state.tokenMap[symbol].token);
    if (book) priced.set(symbol, { ...state.tokenMap[symbol], ...book });
  }
  for (const symbol of state.picks) {
    const p = priced.get(symbol);
    if (p) {
      console.log(`[${new Date(nowMs).toISOString()}] pick ${symbol} bid=${p.bid.toFixed(3)} ask=${p.ask.toFixed(3)} ` +
        `spread=${(p.ask - p.bid).toFixed(3)} end=${new Date(p.endDateMs).toISOString()}`);
    } else {
      console.warn(`[${new Date(nowMs).toISOString()}] pick ${symbol} has no book this tick`);
    }
  }

  // Exits first; thesis-broken exits run even when guards block new buys.
  for (const symbol of held) {
    const p = priced.get(symbol);
    const decision = exitDecision({ bid: p?.bid, nowMs });
    if (!decision) continue;
    console.log(`[${new Date(nowMs).toISOString()}] exit ${symbol}: ${decision} bid=${p.bid.toFixed(3)}`);
    try {
      await placeOrder(cfg, state, {
        symbol,
        asset_class: CONFIG.assetClass,
        side: 'sell',
        type: 'market',
        qty: positions.get(symbol).qtyText,
        time_in_force: CONFIG.timeInForce,
      });
      positions.delete(symbol);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] ${symbol} sell refused: ${err.message}`);
    }
  }

  // Buys: staged tranches into the basket, unless a guard has tripped.
  if (!guards.blocked) {
    const posValues = new Map(
      [...positions].map(([s, p]) => [s, { qty: p.qty, value: p.qty * (priced.get(s)?.bid ?? 0.98) }]),
    );
    const picks = state.picks.map((s) => priced.get(s)).filter(Boolean);
    const orders = planBuys({
      equity,
      picks,
      positions: posValues,
      tranches: state.tranches,
      fills: state.fills,
      feesTotal: Number.isFinite(feesTotal) ? feesTotal : 0,
      nowMs,
    });
    for (const order of orders) {
      try {
        await placeOrder(cfg, state, {
          symbol: order.symbol,
          asset_class: CONFIG.assetClass,
          side: 'buy',
          type: 'market',
          notional: order.notional.toFixed(2),
          time_in_force: CONFIG.timeInForce,
        });
        state.tranches[order.symbol] = (state.tranches[order.symbol] ?? 0) + 1;
        saveState(cfg.stateFile, state);
        console.log(`[${new Date().toISOString()}]   ^ ${order.reason}`);
      } catch (err) {
        console.error(`[${new Date().toISOString()}] ${order.symbol} buy refused: ${err.message}`);
      }
    }
    if (orders.length === 0) console.log(`[${new Date(nowMs).toISOString()}] no buys this tick`);
  }

  saveState(cfg.stateFile, state);
}

// ---------------------------------------------------------------------------
// Config + main. Config errors are fatal (nonzero); tick errors are not.
// ---------------------------------------------------------------------------

export function loadConfig(env = process.env) {
  const apiKey = env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('Missing required environment variable: CT_API_KEY');
  const commit8 = env.RACE_COMMIT8?.trim().toLowerCase();
  if (!commit8 || !COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const pollSec = Number(env.POLL_INTERVAL_SEC ?? '900');
  if (!Number.isFinite(pollSec) || pollSec < 10) throw new Error('POLL_INTERVAL_SEC must be a number >= 10');
  const stateFileRaw = env.STATE_FILE?.trim() || join(homedir(), '.predicted', 'state-predictions.json');
  return {
    baseUrl: env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey,
    commit8,
    pollSec,
    once: env.ONCE === '1',
    stateFile: stateFileRaw.startsWith('~/') ? join(homedir(), stateFileRaw.slice(2)) : resolve(stateFileRaw),
  };
}

async function main() {
  const cfg = loadConfig(); // throws -> nonzero exit, before any tick
  const state = loadState(cfg.stateFile);
  console.log(`Starting certainty-carry bot (commit8=${cfg.commit8}, poll=${cfg.pollSec}s, ` +
    `once=${cfg.once}, state=${cfg.stateFile}, fills=${state.fills}, seq=${state.seq})`);
  for (;;) {
    try {
      await tick(cfg, state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] tick error: ${err.message}`);
    }
    if (cfg.once) break; // ONCE exits 0 even when the tick failed
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
