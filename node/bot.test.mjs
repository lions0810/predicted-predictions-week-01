// Mocked unit tests for the certainty-carry bot: pure functions only,
// no network, no keys. Run: node --test node/bot.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  CONFIG,
  carryPerDay,
  checkGuards,
  contractSymbol,
  eventKey,
  exitDecision,
  filterCandidates,
  isExcludedName,
  loadConfig,
  matchesInclusion,
  planBuys,
  priceQualifies,
} from './bot.mjs';

const END = Date.parse('2026-12-31T23:59:00Z'); // resolves inside the window
const NOW = Date.parse('2026-12-28T00:00:00Z');

function contract(overrides = {}) {
  return {
    symbol: 'PUTIN_OUT_BEFORE_2027_NO.POLYMARKET',
    slug: 'putin-out-before-2027',
    question: 'Putin out before 2027?',
    token: '111',
    bid: 0.985,
    ask: 0.99,
    endDateMs: END,
    volume: 1000,
    ...overrides,
  };
}

test('symbol mapping: slug to predicted.gg symbol', () => {
  assert.equal(
    contractSymbol('putin-out-before-2027', 'NO', '111'),
    'PUTIN_OUT_BEFORE_2027_NO.POLYMARKET',
  );
  assert.equal(
    contractSymbol('will-x-dip-to-50-in-december', 'YES', '222'),
    'WILL_X_DIP_TO_50_IN_DECEMBER_YES.POLYMARKET',
  );
  // Punctuation collapses to single underscores, edges trimmed.
  assert.equal(contractSymbol('--a--b--', 'YES', '1'), 'A_B_YES.POLYMARKET');
});

test('symbol mapping: long slugs truncate with a token hash, 64 chars max', () => {
  const slug = 'a'.repeat(80);
  const s1 = contractSymbol(slug, 'NO', 'token-1');
  const s2 = contractSymbol(slug, 'NO', 'token-2');
  assert.equal(s1.length, 64);
  assert.ok(s1.endsWith('_NO.POLYMARKET'));
  assert.notEqual(s1, s2); // hash separates same-prefix markets
  assert.equal(s1, contractSymbol(slug, 'NO', 'token-1')); // deterministic
});

test('event key groups both sides of one market', () => {
  assert.equal(eventKey(contract()), 'putin-out-before-2027');
  assert.equal(
    eventKey({ symbol: 'FOO_BAR_YES.POLYMARKET' }),
    'FOO_BAR',
  );
});

test('inclusion patterns match structural near-impossibilities', () => {
  for (const name of [
    'Putin out before 2027?',
    'Maduro out as leader of Venezuela by Dec 31?',
    'Iranian regime falls by December 31?',
    'US strike on Iran by December 31?',
    'GENIUS Act signed into law in 2025?',
    'Maduro in US custody by Dec 31?',
    'Bitcoin dip to $50k in December?',
    'Will the US capture Maduro by Dec 31?',
  ]) {
    assert.ok(matchesInclusion(name), name);
  }
  assert.ok(!matchesInclusion('Will it rain in London on Dec 31?'));
});

test('exclusion keywords reject two-sided and entertainment markets', () => {
  for (const name of [
    'Ukraine ceasefire continues through December?',
    'Total corners over 9.5?',
    'Will the Lakers win the championship?',
    'Top grossing movie of 2026?',
    'Best AI model at end of December?',
    'Democratic nomination winner?',
    'Election winner in Honduras?',
  ]) {
    assert.ok(isExcludedName(name), name);
  }
  assert.ok(!isExcludedName('Putin out before 2027?'));
});

test('price filter: ask band, spread, and end-date window', () => {
  assert.ok(priceQualifies(contract()));
  assert.ok(priceQualifies(contract({ ask: 0.965, bid: 0.95 }))); // band low edge
  assert.ok(priceQualifies(contract({ ask: 0.995, bid: 0.98 }))); // band high edge
  assert.ok(!priceQualifies(contract({ ask: 0.964, bid: 0.95 }))); // too risky
  assert.ok(!priceQualifies(contract({ ask: 0.996, bid: 0.99 }))); // no carry left
  assert.ok(!priceQualifies(contract({ ask: 0.99, bid: 0.965 }))); // spread 0.025
  assert.ok(!priceQualifies(contract({ endDateMs: Date.parse('2026-12-27T00:00:00Z') })));
  assert.ok(!priceQualifies(contract({ endDateMs: Date.parse('2027-01-03T00:00:00Z') })));
  assert.ok(!priceQualifies(contract({ bid: NaN })));
});

test('candidate filter keeps the near-certain side, drops the rest', () => {
  const picks = filterCandidates([
    contract(), // NO side at 0.99: keep
    contract({ symbol: 'PUTIN_OUT_BEFORE_2027_YES.POLYMARKET', token: '112', bid: 0.005, ask: 0.01 }),
    contract({
      symbol: 'CEASEFIRE_CONTINUES_YES.POLYMARKET', slug: 'ceasefire-continues',
      question: 'Ceasefire continues through December?', token: '113',
    }), // excluded keyword even at a carry price
    contract({
      symbol: 'RAIN_IN_LONDON_NO.POLYMARKET', slug: 'rain-in-london',
      question: 'Rain in London on Dec 31?', token: '114',
    }), // no inclusion match
    contract({
      symbol: 'REGIME_FALLS_NO.POLYMARKET', slug: 'regime-falls-2026',
      question: 'Regime falls in 2026?', token: '115', bid: 0.90, ask: 0.93,
    }), // ask below the band: repriced risk, skip
  ]);
  assert.deepEqual(picks.map((p) => p.symbol), ['PUTIN_OUT_BEFORE_2027_NO.POLYMARKET']);
});

test('candidate filter skips an event where both sides qualify', () => {
  const picks = filterCandidates([
    contract(),
    contract({ symbol: 'PUTIN_OUT_BEFORE_2027_YES.POLYMARKET', token: '112', bid: 0.98, ask: 0.99 }),
  ]);
  assert.equal(picks.length, 0);
});

test('candidate ranking: most carry per day to resolution first', () => {
  const sooner = contract({
    symbol: 'SOONER_OUT_NO.POLYMARKET', slug: 'sooner-out-before-2027',
    question: 'Leader out before 2027?', token: '201',
    bid: 0.98, ask: 0.985, endDateMs: Date.parse('2026-12-29T00:00:00Z'),
  });
  const later = contract({
    symbol: 'LATER_OUT_NO.POLYMARKET', slug: 'later-out-before-2027',
    question: 'Leader out before 2027?', token: '202',
    bid: 0.97, ask: 0.975, endDateMs: Date.parse('2027-01-02T00:00:00Z'),
  });
  // Later has more total carry, sooner earns it faster per day.
  assert.ok(carryPerDay(sooner, NOW) > carryPerDay(later, NOW));
  const picks = filterCandidates([later, sooner], CONFIG, NOW);
  assert.deepEqual(picks.map((p) => p.symbol), [sooner.symbol, later.symbol]);
});

test('sizing: a cached pick that has already ended is never bought', () => {
  const stale = pick(1, { endDateMs: Date.parse('2026-12-29T00:00:00Z') });
  const orders = planBuys({
    equity: 10_000, picks: [stale], positions: new Map(),
    nowMs: Date.parse('2026-12-30T00:00:00Z'),
  });
  assert.equal(orders.length, 0);
});

test('guards: day loss >1% or drawdown >2.5% blocks new buys', () => {
  assert.equal(checkGuards({ equity: 1000, startEquity: 1000, dayStartEquity: 1000 }).blocked, false);
  assert.equal(checkGuards({ equity: 991, startEquity: 1000, dayStartEquity: 1000 }).blocked, false);
  assert.equal(checkGuards({ equity: 989, startEquity: 1000, dayStartEquity: 1000 }).blocked, true);
  // Drawdown trips even on a flat day.
  assert.equal(checkGuards({ equity: 974, startEquity: 1000, dayStartEquity: 974 }).blocked, true);
  assert.equal(checkGuards({ equity: 976, startEquity: 1000, dayStartEquity: 976 }).blocked, false);
});

test('exit rules: hold to resolution, leave on broken thesis, lock in late', () => {
  assert.equal(exitDecision({ bid: 0.99, nowMs: NOW }), null);
  assert.equal(exitDecision({ bid: 0.90, nowMs: NOW }), null); // boundary holds
  assert.equal(exitDecision({ bid: 0.899, nowMs: NOW }), 'thesis-broken');
  assert.equal(exitDecision({ bid: NaN, nowMs: NOW }), null);
  const lockIn = Date.parse('2027-01-02T12:00:00Z');
  assert.equal(exitDecision({ bid: 0.985, nowMs: lockIn - 1 }), null);
  assert.equal(exitDecision({ bid: 0.985, nowMs: lockIn }), 'lock-in');
  assert.equal(exitDecision({ bid: 0.97, nowMs: lockIn }), null); // not close enough to par
  const flatten = Date.parse('2027-01-02T21:47:00Z');
  assert.equal(exitDecision({ bid: 0.96, nowMs: flatten }), 'flatten');
  assert.equal(exitDecision({ bid: 0.94, nowMs: flatten }), null); // keep: mark counts
});

function pick(i, overrides = {}) {
  return contract({
    symbol: `EVENT_${i}_NO.POLYMARKET`,
    slug: `event-${i}-out-before-2027`,
    question: `Leader ${i} out before 2027?`,
    token: String(1000 + i),
    ...overrides,
  });
}

test('sizing: first tick stages half-size tranches into at most 8 contracts', () => {
  const picks = Array.from({ length: 12 }, (_, i) => pick(i));
  const orders = planBuys({ equity: 10_000, picks, positions: new Map(), nowMs: NOW });
  assert.equal(orders.length, 8);
  for (const o of orders) assert.equal(o.notional, 350); // 3.5% of equity
  assert.ok(orders.reduce((s, o) => s + o.notional, 0) <= 0.56 * 10_000);
});

test('sizing: second tranche tops up to the 7% target, then stops', () => {
  const picks = [pick(1)];
  const positions = new Map([[picks[0].symbol, { qty: 354, value: 350 }]]);
  const orders = planBuys({
    equity: 10_000, picks, positions, tranches: { [picks[0].symbol]: 1 }, nowMs: NOW,
  });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].notional, 350);
  assert.equal(orders[0].reason, 'tranche-2');

  const full = new Map([[picks[0].symbol, { qty: 707, value: 700 }]]);
  assert.equal(planBuys({
    equity: 10_000, picks, positions: full, tranches: { [picks[0].symbol]: 2 }, nowMs: NOW,
  }).length, 0);
});

test('sizing: deployed cap and single-order cap bind', () => {
  const picks = Array.from({ length: 8 }, (_, i) => pick(i));
  // Already 54% deployed elsewhere: only 2% of room left in total.
  const positions = new Map([['OTHER_NO.POLYMARKET', { qty: 5500, value: 5400 }]]);
  const orders = planBuys({ equity: 10_000, picks, positions, nowMs: NOW });
  const total = orders.reduce((s, o) => s + o.notional, 0);
  assert.ok(total <= 200 + 1e-9, `total ${total}`);
  for (const o of orders) assert.ok(o.notional <= CONFIG.maxOrderFrac * 10_000);
});

test('sizing: tranche bumps up to clear min_qty, or skips if caps forbid', () => {
  // Equity $150: 3.5% = $5.25 buys ~5.3 contracts at 0.99 -- above min 5.
  const ok = planBuys({ equity: 150, picks: [pick(1)], positions: new Map(), nowMs: NOW });
  assert.equal(ok.length, 1);
  assert.ok(ok[0].notional / 0.99 >= CONFIG.minQty);
  // Equity $100: min notional ~$5.00 is 5% of equity, within the 8% order cap.
  const bumped = planBuys({ equity: 100, picks: [pick(1)], positions: new Map(), nowMs: NOW });
  assert.equal(bumped.length, 1);
  assert.ok(bumped[0].notional >= CONFIG.minQty * 0.99);
  assert.ok(bumped[0].notional <= CONFIG.maxOrderFrac * 100);
  // Equity $50: min notional would breach the 8% single-order cap: skip.
  const skipped = planBuys({ equity: 50, picks: [pick(1)], positions: new Map(), nowMs: NOW });
  assert.equal(skipped.length, 0);
});

test('sizing: buys re-check the live price band every tick', () => {
  const repriced = pick(1, { bid: 0.93, ask: 0.95 }); // thesis repricing
  const noCarry = pick(2, { bid: 0.995, ask: 0.999 });
  const orders = planBuys({ equity: 10_000, picks: [repriced, noCarry], positions: new Map(), nowMs: NOW });
  assert.equal(orders.length, 0);
});

test('fill floor: reserve contracts unlock after Dec 31 when fills < 10', () => {
  const picks = Array.from({ length: 12 }, (_, i) => pick(i));
  const positions = new Map(picks.slice(0, 8).map((p) => [p.symbol, { qty: 707, value: 700 }]));
  const tranches = Object.fromEntries(picks.slice(0, 8).map((p) => [p.symbol, 2]));
  const floorNow = Date.parse('2026-12-31T06:00:00Z');
  const orders = planBuys({
    equity: 10_000, picks, positions, tranches, fills: 8, feesTotal: 0, nowMs: floorNow,
  });
  // Deployed cap still binds: 8 x $700 = $5600 = 56% already, so even in
  // fill-floor mode there is no room for reserve contracts.
  assert.equal(orders.length, 0);
});

test('fill floor: top-ups and reserves respect caps and the fee stop', () => {
  const picks = Array.from({ length: 12 }, (_, i) => pick(i));
  const positions = new Map(picks.slice(0, 4).map((p) => [p.symbol, { qty: 707, value: 700 }]));
  const tranches = Object.fromEntries(picks.slice(0, 4).map((p) => [p.symbol, 2]));
  const floorNow = Date.parse('2026-12-31T06:00:00Z');
  const orders = planBuys({
    equity: 10_000, picks, positions, tranches, fills: 8, feesTotal: 1, nowMs: floorNow,
  });
  assert.ok(8 + orders.length >= 12, `fills reach target: ${orders.length} orders`);
  const deployed = 2800 + orders.reduce((s, o) => s + o.notional, 0);
  assert.ok(deployed <= 0.56 * 10_000 + 1e-9);
  for (const o of orders) assert.ok(o.notional <= CONFIG.maxOrderFrac * 10_000);
  // Fees above 0.08% of equity stop fill-floor buying entirely.
  const stopped = planBuys({
    equity: 10_000, picks, positions, tranches, fills: 8, feesTotal: 9, nowMs: floorNow,
  });
  assert.equal(stopped.length, 0);
  // Before Dec 31 there is no floor mode: reserves stay untouched.
  const early = planBuys({
    equity: 10_000, picks, positions, tranches, fills: 8, feesTotal: 0, nowMs: NOW,
  });
  assert.ok(early.every((o) => picks.slice(0, 8).some((p) => p.symbol === o.symbol)));
});

test('config: missing key or bad commit8 is a fatal config error', () => {
  assert.throws(() => loadConfig({ RACE_COMMIT8: 'abcd1234' }), /CT_API_KEY/);
  assert.throws(() => loadConfig({ CT_API_KEY: 'x' }), /RACE_COMMIT8/);
  assert.throws(() => loadConfig({ CT_API_KEY: 'x', RACE_COMMIT8: 'nope' }), /RACE_COMMIT8/);
  const cfg = loadConfig({ CT_API_KEY: 'x', RACE_COMMIT8: 'ABCD1234' });
  assert.equal(cfg.commit8, 'abcd1234');
  assert.equal(cfg.baseUrl, 'https://api.predicted.gg');
  assert.equal(cfg.pollSec, 900);
  assert.ok(cfg.stateFile.endsWith('state-predictions.json'));
});
