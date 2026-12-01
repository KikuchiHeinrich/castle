import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { generateGameSource } from './build-game.mjs';
import { applyGameAction, createMatch, playerView } from './game.js';
import { ALL, best } from './game-source.generated.js';

const members = [
  { id: 'alpha', nickname: '林' },
  { id: '__proto__', nickname: '<城>' },
  { id: 'charlie', nickname: '白露' },
  { id: 'delta', nickname: '🚩' },
];
const cardsById = new Map(ALL.map(card => [card.id, card]));
const current = state => state.players[state.turn];
const play = (ids, extra, allIn = false, boardIds = [], pickReveal = null) => ({
  type: 'play', ids, boardIds, pickReveal, extra, allIn,
});
const action = type => ({ type });

function rigHands(state, hands) {
  const used = new Set(hands.flat());
  assert.equal(used.size, 6 * state.players.length);
  state.players.forEach((p, i) => {
    p.hand = hands[i].map(id => ({ ...cardsById.get(id) }));
  });
  state.board = [];
  state.riverCards = [];
  state.riverRevealed = true;
  state.deck = ALL.filter(card => !used.has(card.id)).map(card => ({ ...card }));
}

function assertConserved(state, expected) {
  const available = state.players.reduce((chips, p) => chips + p.chips, 0);
  const inPlay = state.phase === 'bet' ? state.pot : 0;
  assert.equal(available + inPlay, expected);
  assert(state.players.every(p => Number.isSafeInteger(p.chips) && p.chips >= 0));
}

function rejectUnchanged(state, playerId, move, code = 'INVALID_ACTION') {
  const before = structuredClone(state);
  assert.throws(() => applyGameAction(state, playerId, move), { code });
  assert.deepEqual(state, before);
}

test('server rules are regenerated from the browser without depending on its UI', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const generated = readFileSync(new URL('./game-source.generated.js', import.meta.url), 'utf8');
  assert.equal(generateGameSource(html), generated);
  const uiOnlyEdit = html.replace('cards.forEach(c=>UI.fresh.add(c.id));', 'UI.fresh.clear();')
    .replace('UI.justRaisedId=p.id;', 'UI.justRaisedId=null;');
  assert.notEqual(uiOnlyEdit, html);
  assert.equal(generateGameSource(uiOnlyEdit), generated);
  assert.notEqual(generateGameSource(html.replace('if(k===1)type=1;', 'if(k===1)type=2;')), generated);
});

test('retains every updated card class and ace-low straights', () => {
  const examples = [
    's2', 's2 s5 s7', 's2 c2', 's2 c3 h4', 's2 c2 s5 c5',
    's2 s5 s7 s10', 's2 c3 h4 d5', 's2 c2 h2', 's2 s3 s4', 's2 c2 s5 c5 s9 c9',
    's2 c3 h4 d5 s6', 's2 s5 s7 s10 s14', 's2 c2 h2 s5 c5', 's2 c3 h4 d5 s6 c7',
    's2 s3 s4 s5', 's2 s5 s7 s10 s12 s14', 's2 c2 s3 c3 s4 c4', 's2 c2 h2 d2',
    's2 c2 h2 s5 c5 h5', 's2 c2 h2 d2 s5 c5', 's2 s3 s4 s5 s6', 's2 s3 s4 s5 s6 s7',
  ];
  for (const [index, sample] of examples.entries()) {
    assert.equal(best(sample.split(' ').map(id => cardsById.get(id))).type, index + 1, sample);
  }
  const wheel = best(['s14', 'c2', 'h3', 'd4', 'c5'].map(id => cardsById.get(id)));
  assert.equal(wheel.type, 11);
  assert.equal(wheel.top, 5);
});

test('shuffles a complete deck without using Math.random and persists deterministic seat views', () => {
  const originalRandom = Math.random;
  let states;
  try {
    Math.random = () => { throw new Error('Game shuffle used Math.random'); };
    states = Array.from({ length: 4 }, () => createMatch(members));
  } finally {
    Math.random = originalRandom;
  }
  const orders = states.map(state => [
    ...state.deck,
    ...state.board.map(s => s.card),
    ...state.riverCards.map(r => r.card),
    ...state.players.flatMap(p => p.hand),
  ].map(card => card.id));
  assert(orders.every(order => order.length === 52 && new Set(order).size === 52));
  assert(new Set(orders.map(order => order.join(','))).size > 1);

  const [state] = states;
  const restored = JSON.parse(JSON.stringify(state));
  for (const { id } of members) {
    assert.deepEqual(playerView(restored, id), playerView(state, id));
  }
  const detached = playerView(state, members[0].id);
  detached.players[0].hand[0].r = -1;
  detached.log.length = 0;
  detached.stages[0].ante = 1000;
  assert.deepEqual(state, restored);
  assertConserved(state, 120);
});

test('rejects malformed, nonturn, mismatched and wrong-phase actions without changing state', () => {
  const state = createMatch(members.slice(0, 2));
  const [a, b] = state.players;
  const [own] = a.hand;
  rejectUnchanged(state, b.id, action('fold'), 'NOT_YOUR_TURN');
  rejectUnchanged(state, 'someone-else', action('fold'), 'PLAYER_NOT_FOUND');
  rejectUnchanged(state, a.id, action('ready'), 'INVALID_PHASE');
  for (const bad of [
    null, [], action('restart'), action('agree'), play([], 1), play([own.id, own.id], 1),
    play([b.hand[0].id], 1), play([own.id], -1), play([own.id], '1'), play([own.id], 1.5),
    play([own.id], Infinity), play([own.id], Number.MAX_SAFE_INTEGER + 1), play([own.id], 2),
    play([own.id], 1, true), { type: 'play', ids: [own.id], extra: 1 },
    { type: 'prep', ids: [own.id, own.id] }, { type: 'prep', ids: [b.hand[0].id] },
  ]) {
    rejectUnchanged(state, a.id, bad);
  }
  applyGameAction(state, a.id, play([own.id], 0));
  applyGameAction(state, b.id, play([b.hand[0].id], 1));
  rejectUnchanged(state, a.id, action('agree'));
  rejectUnchanged(state, a.id, { type: 'prep', ids: [a.hand[0].id] });
  applyGameAction(state, a.id, action('fold'));
  rejectUnchanged(state, b.id, action('fold'), 'INVALID_PHASE');
  assertConserved(state, 60);

  assert.throws(() => createMatch(members.map(m => ({ ...m, id: 'duplicate' }))), { code: 'INVALID_MEMBERS' });
  assert.throws(() => createMatch(members, { chips: 201 }), { code: 'INVALID_CONFIG' });
  assert.throws(() => createMatch(members, { stages: [{ from: 2, ante: 1, mult: 1 }] }), { code: 'INVALID_CONFIG' });
  assert.throws(() => createMatch(members, { stages: [{ from: 1, ante: -1, mult: 1 }] }), { code: 'INVALID_CONFIG' });
});

test('prep swaps one or two cards before deployment and handles deck exhaustion atomically', () => {
  const state = createMatch(members);
  const [a, b] = state.players;
  const original = [...a.hand];
  const [top] = state.deck.slice(-1);
  const originalPot = state.pot;
  applyGameAction(state, a.id, { type: 'prep', ids: [original[0].id] });
  assert.deepEqual(a.hand, [...original.slice(1), top]);
  assert.equal(a.prepCost, 0);
  assert.equal(state.pot, originalPot);
  assert.equal(current(state), a);
  rejectUnchanged(state, a.id, { type: 'prep', ids: [a.hand[0].id] });

  applyGameAction(state, a.id, play([a.hand[0].id], 1));
  const remaining = state.deck;
  state.deck = remaining.slice(-1);
  const swap = { type: 'prep', ids: b.hand.slice(0, 2).map(card => card.id) };
  rejectUnchanged(state, b.id, swap);
  state.deck = remaining;
  const previousChips = b.chips;
  const previousPot = state.pot;
  applyGameAction(state, b.id, swap);
  assert.equal(b.prepCost, 1);
  assert.equal(b.chips, previousChips - 1);
  assert.equal(state.pot, previousPot + 1);
  assert.equal(current(state), b);
  assertConserved(state, 120);
});

test('only public batch cards and nonfolded showdown fields reach other players', () => {
  const state = createMatch(members);
  rigHands(state, [
    ['s14', 's3', 's5', 's6', 's8', 's10'],
    ['c2', 'h14', 'c4', 'c5', 'c6', 'c8'],
    ['d2', 's7', 'd5', 'd6', 'd8', 'd10'],
    ['h2', 'c14', 'h4', 'h5', 'h6', 'h8'],
  ]);
  const [a, b, c, d] = state.players;
  applyGameAction(state, a.id, play(['s14'], 1));
  applyGameAction(state, b.id, play(['c2', 'h14'], 1));
  applyGameAction(state, c.id, play(['d2', 's7'], 1));
  applyGameAction(state, d.id, play(['h2', 'c14'], 1));

  const during = playerView(state, a.id);
  assert(!Object.hasOwn(during, 'deck'));
  assert.equal(during.turn, 0);
  assert.equal(during.players[1].batches[0].reveal, 'h14');
  assert.deepEqual(during.players[1].field[0], cardsById.get('h14'));
  assert.deepEqual(Object.keys(during.players[1].field[1]).sort(), ['hidden', 'id']);
  assert.equal(during.players[1].field[1].hidden, true);
  assert.equal(during.players[1].ev, null);
  assert(during.players[1].hand.every(card => card.hidden && !Object.hasOwn(card, 's')));
  assert.equal(playerView(state, b.id).players[0].batches[0].reveal, null);
  assert.equal(playerView(state, b.id).players[0].field[0].hidden, true);
  assert.deepEqual(during.players[0].field[0], cardsById.get('s14'));
  assert(during.log.some(row => row.who === '&lt;城&gt;'));

  applyGameAction(state, a.id, action('agree'));
  applyGameAction(state, b.id, action('agree'));
  applyGameAction(state, c.id, action('fold'));
  c.ev = best(c.field);
  applyGameAction(state, d.id, action('agree'));
  assert.equal(state.phase, 'result');
  assert.equal(state.result.mode, 'show');
  const result = playerView(state, a.id);
  assert.deepEqual(playerView(JSON.parse(JSON.stringify(state)), a.id), result);
  assert.deepEqual(result.result.rows, [a.id, d.id, b.id, c.id]);
  assert.equal(result.result.winner, a.id);
  assert.equal(result.result.second, d.id);
  assert.deepEqual(result.players[1].field, b.field);
  assert.deepEqual(result.players[1].ev, b.ev);
  assert.equal(result.players[2].ev, null);
  assert(result.players[2].field.some(card => card.hidden));
  const serialized = JSON.stringify(result);
  assert(!serialized.includes('"id":"d2"'));
  for (const p of [b, c, d]) {
    for (const card of p.hand) assert(!serialized.includes(`"id":"${card.id}"`));
  }
  assertConserved(state, 120);
});

test('keeps the winning field private when the round ends by folding', () => {
  const state = createMatch(members.slice(0, 2));
  const [a, b] = state.players;
  const [card] = a.hand;
  applyGameAction(state, a.id, play([card.id], 1));
  applyGameAction(state, b.id, action('fold'));
  assert.equal(state.result.mode, 'fold');
  const winnerView = playerView(state, a.id);
  assert.deepEqual(winnerView.players[0].field, [card]);
  assert.equal(winnerView.players[0].ev.type, 1);
  const observerView = playerView(state, b.id);
  assert.equal(observerView.players[0].field[0].hidden, true);
  assert.equal(observerView.players[0].ev, null);
  assert(!JSON.stringify(observerView).includes(`"id":"${card.id}"`));
});

test('settles an undercall all-in with multiple side pots and an unmatched refund', () => {
  const state = createMatch(members, { chips: 8, stages: [{ from: 1, ante: 1, mult: 3 }] });
  rigHands(state, [
    ['s14', 'h2', 's2', 's3', 's4', 's5'],
    ['s13', 'c2', 'c3', 'c4', 'c7', 'c8'],
    ['s12', 'c5', 'h8', 'h4', 'h6', 'h10'],
    ['s11', 'c6', 'h9', 'd2', 'd4', 'd6'],
  ]);
  const [a, b, c, d] = state.players;
  [2, 6, 8, 12].forEach((chips, index) => {
    state.players[index].chips = chips;
    state.players[index].start = chips + 1;
  });
  for (const [p, move] of [
    [a, play(['s14'], 0)], [b, play(['s13', 'c2'], 6)], [c, play(['s12', 'c5', 'h8'], 8)],
    [d, play(['s11', 'c6', 'h9'], 9)], [a, play([], 2, true)], [d, action('agree')],
  ]) {
    assert.equal(applyGameAction(state, p.id, move), state);
    assertConserved(state, 32);
  }
  assert.equal(state.result.winner, a.id);
  assert.equal(state.result.mainPot, 12);
  assert.equal(state.result.basePot, 29);
  assert.deepEqual(state.players.map(p => p.chips), [12, 12, 4, 4]);
  assert.deepEqual(state.players.map(p => p.sideWin), [0, 12, 4, 0]);
  assert.deepEqual(state.players.map(p => p.refund), [0, 0, 0, 1]);
  assert.deepEqual(state.players.map(p => p.allIn), [true, true, true, false]);
});

test('applies smooth showdown multiplier and royal levy only to participating warriors', () => {
  const state = createMatch(members.slice(0, 3), { chips: 100, stages: [{ from: 1, ante: 2, mult: 3 }] });
  rigHands(state, [
    ['s9', 's10', 's11', 's12', 's13', 's14'],
    ['c2', 'd4', 'c3', 'c4', 'c7', 'c8'],
    ['s2', 's3', 'h8', 'h4', 'h6', 'h10'],
  ]);
  const [a, b, c] = state.players;
  applyGameAction(state, a.id, play(a.hand.map(card => card.id), 4));
  applyGameAction(state, b.id, play(['c2', 'd4'], 4));
  applyGameAction(state, c.id, action('fold'));
  applyGameAction(state, a.id, action('agree'));
  applyGameAction(state, b.id, action('agree'));
  assert.equal(a.ev.type, 22);
  assert.deepEqual(state.result.bonus, { mult: 5, levy: 5, tier: 5, badge: '×5+5' });
  assert.equal(state.result.multPot, 29);
  assert.deepEqual(state.players.map(p => p.chips), [137, 65, 98]);
  assertConserved(state, 300);
});

test('allows a zero-chip ante player to deploy all-in and closes after the surviving player readies', () => {
  const state = createMatch(members.slice(0, 2), { chips: 8, stages: [{ from: 1, ante: 10, mult: 1 }] });
  const [a, b] = state.players;
  applyGameAction(state, a.id, play([a.hand[0].id], 0, true));
  applyGameAction(state, b.id, play([b.hand[0].id], 0, true));
  assert.equal(state.phase, 'result');
  const winningId = state.result.winner;
  const loser = state.players.find(p => p.id !== winningId);
  rejectUnchanged(state, loser.id, action('ready'), 'NOT_ELIGIBLE');
  applyGameAction(state, winningId, action('ready'));
  assert.equal(state.phase, 'over');
  assert.equal(state.champion, winningId);
  assert.equal(loser.out, true);
  assertConserved(state, 16);
});

for (const seats of [2, 3, 4]) {
  test(`completes a ${seats}-player match and waits for every eligible survivor each round`, () => {
    const stages = [{ from: 1, ante: 1, mult: 1 }, { from: 2, ante: 2, mult: 2 }, { from: 3, ante: 3, mult: 3 }];
    const state = createMatch(members.slice(0, seats), { chips: 8, stages });
    const first = state.players[0];
    const last = state.players.at(-1);
    const total = 8 * seats;
    let spectated = false;
    let turns = 0;
    while (state.phase !== 'over') {
      assert(++turns < 40, 'scripted match must end in a few rounds');
      if (state.phase === 'bet') {
        assert.equal(state.ante, stages[Math.min(2, state.round - 1)].ante);
        assert.equal(state.mult, stages[Math.min(2, state.round - 1)].mult);
        const player = current(state);
        if (state.round === 1 && !player.field.length && (player === first || player === last)) {
          applyGameAction(state, player.id, play(player.hand.map(card => card.id), 6));
        } else if (player === last) {
          applyGameAction(state, player.id, play(player.hand.slice(0, 1).map(card => card.id), 0));
        } else {
          applyGameAction(state, player.id, action('fold'));
        }
      } else {
        const round = state.round;
        const survivors = state.players.filter(p => !p.out && p.chips > 0);
        if (first.out) {
          spectated = true;
          rejectUnchanged(state, first.id, action('ready'), 'NOT_ELIGIBLE');
          const spectator = playerView(state, first.id).players[0];
          assert.equal(spectator.out, true);
          assert.equal(spectator.bet + spectator.paid + spectator.prepCost, 0);
          assert.deepEqual(spectator.hand, []);
        }
        for (const p of survivors.slice(0, -1)) {
          applyGameAction(state, p.id, action('ready'));
          assert.equal(state.phase, 'result');
          assert.equal(state.round, round);
        }
        applyGameAction(state, survivors.at(-1).id, action('ready'));
        if (state.phase !== 'over') {
          assert.equal(state.round, round + 1);
          assert(state.players.every(p => p.out || p.hand.length === 6));
          const remainingCards = [
            ...state.deck,
            ...state.board.map(s => s.card),
            ...state.riverCards.map(r => r.card),
            ...state.players.flatMap(p => p.hand),
          ];
          assert.equal(new Set(remainingCards.map(card => card.id)).size, 52);
        }
      }
      assertConserved(state, total);
    }
    assert.equal(state.champion, last.id);
    assert.equal(last.chips, total);
    assert.equal(spectated, seats > 2);
    assert.equal(last.stats.knockouts, seats - 1);
  });
}

test('copies shared vanguard cards across players, enforces 6-card manual limit, and requires >= 1 private card', () => {
  const state = createMatch(members.slice(0, 2), { chips: 30, vanguard: 1, river: 0, stages: [{ from: 1, ante: 1, mult: 2 }] });
  const [a, b] = state.players;
  const boardId = state.board[0].id;
  rejectUnchanged(state, a.id, play([], 0, false, [boardId]));
  rejectUnchanged(state, a.id, play(a.hand.map(c => c.id), 12, false, [boardId]));
  applyGameAction(state, a.id, play(a.hand.slice(0, 5).map(c => c.id), 12, false, [boardId]));
  assert.equal(a.field.length, 6);
  assert.equal(a.bet, 12);
  assert.deepEqual(state.board[0].users, [a.id]);
  applyGameAction(state, b.id, play(b.hand.slice(0, 5).map(c => c.id), 12, false, [boardId]));
  assert.deepEqual(state.board[0].users, [a.id, b.id]);
  assert.equal(b.field.length, 6);
  assert.notEqual(a.field.at(-1), b.field.at(-1));
  rejectUnchanged(state, a.id, play([], 0, false, [boardId]));
  assertConserved(state, 60);
});

test('auto-attaches revealed river cards to all non-folded fields beyond 6 without raising cap', () => {
  const state = createMatch(members.slice(0, 2), { chips: 30, vanguard: 0, river: 2, stages: [{ from: 1, ante: 1, mult: 1 }] });
  const [a, b] = state.players;
  const viewBefore = playerView(state, a.id);
  assert(!Object.hasOwn(viewBefore, 'riverCards'));
  assert.equal(viewBefore.riverRevealed, false);
  assert.equal(viewBefore.riverCount, 2);
  assert.equal(viewBefore.board.length, 0);

  applyGameAction(state, a.id, play(a.hand.map(c => c.id), 6));
  applyGameAction(state, b.id, play(b.hand.map(c => c.id), 6));
  applyGameAction(state, a.id, action('agree'));
  applyGameAction(state, b.id, action('agree'));

  assert.equal(state.phase, 'bet');
  assert.equal(state.riverRevealed, true);
  assert.equal(state.board.length, 2);
  assert.equal(a.field.length, 8);
  assert.equal(b.field.length, 8);
  assert(state.board.every(sl => sl.source === 'river' && sl.users.length === 2));
  assert.equal(a.agreed, false);
  assert.equal(b.agreed, false);
  rejectUnchanged(state, a.id, play([], 1));
  rejectUnchanged(state, a.id, play([], 0, false, [state.board[0].id]));
  applyGameAction(state, a.id, action('agree'));
  applyGameAction(state, b.id, action('agree'));
  assert.equal(state.phase, 'result');
  assert.equal(a.ev.junk, 8 - a.ev.cards.length);
  assert.equal(b.ev.junk, 8 - b.ev.cards.length);
  assertConserved(state, 60);
});

test('graduated reveals allow picking middle card on 6-card play and show keptCount', () => {
  const state = createMatch(members.slice(0, 3), { chips: 30, vanguard: 0, river: 0, stages: [{ from: 1, ante: 1, mult: 1 }] });
  rigHands(state, [
    ['s2', 's5', 's7', 's9', 's11', 's14'],
    ['c2', 'c4', 'c6', 'c8', 'c10', 'c12'],
    ['d2', 'd4', 'd6', 'd8', 'd10', 'd12'],
  ]);
  const [a, b, c] = state.players;
  applyGameAction(state, a.id, play(['s2', 's5', 's7', 's9', 's11', 's14'], 1, false, [], 's7'));
  const viewB = playerView(state, b.id);
  const visA = viewB.players.find(p => p.id === a.id);
  assert.deepEqual(visA.batches[0].reveals, ['s14', 's7', 's2']);
  const revealedIds = visA.field.filter(card => !card.hidden).map(card => card.id).sort();
  assert.deepEqual(revealedIds, ['s14', 's2', 's7'].sort());
  applyGameAction(state, b.id, action('fold'));
  applyGameAction(state, c.id, action('fold'));
  applyGameAction(state, a.id, action('ready'));
  applyGameAction(state, b.id, action('ready'));
  applyGameAction(state, c.id, action('ready'));
  assert.equal(state.round, 2);
  const r2View = playerView(state, a.id);
  assert.equal(r2View.players.find(p => p.id === b.id).keptCount, 6);
  assert.equal(r2View.players.find(p => p.id === a.id).keptCount, 0);
  assertConserved(state, 90);
});

test('defense is disabled in 2P, settles dual-pool & multiplier immunity in 3P, and supports All-Defend Option B', () => {
  const s2 = createMatch(members.slice(0, 2), { chips: 30, vanguard: 0, river: 0 });
  rejectUnchanged(s2, s2.players[0].id, { type: 'defend', ids: [s2.players[0].hand[0].id] });

  const s3 = createMatch(members.slice(0, 3), { chips: 30, vanguard: 0, river: 0, stages: [{ from: 1, ante: 1, mult: 1 }] });
  rigHands(s3, [
    ['s9', 's10', 's11', 's12', 's13', 's14'],
    ['c9', 'c10', 'c11', 'c12', 'c13', 'c14'],
    ['d2', 'h4', 's7', 'c3', 'd6', 'h8'],
  ]);
  const [a, b, c] = s3.players;
  applyGameAction(s3, a.id, { type: 'defend', ids: a.hand.map(x => x.id) });
  assert.equal(a.defending, true);
  assert.equal(a.defFee, 6);
  applyGameAction(s3, b.id, play(b.hand.map(x => x.id), 5));
  applyGameAction(s3, c.id, play(c.hand.map(x => x.id), 5));
  applyGameAction(s3, b.id, action('agree'));
  applyGameAction(s3, c.id, action('agree'));
  assert.equal(s3.phase, 'result');
  assert.equal(s3.result.taxWinner, a.id);
  assert.equal(s3.result.betWinner, b.id);
  assert.equal(a.extraPaid, 0);
  assert.equal(a.chips, 32);
  assert.equal(b.chips, 58);
  assert.equal(c.chips, 0);
  assertConserved(s3, 90);

  const sAll = createMatch(members.slice(0, 3), { chips: 30, vanguard: 0, river: 0, stages: [{ from: 1, ante: 1, mult: 1 }] });
  rigHands(sAll, [
    ['s14', 's13', 'c2', 'c4', 'c6', 'c8'],
    ['d3', 'd5', 'd7', 'd9', 'd11', 'd13'],
    ['h2', 'h4', 'h6', 'h8', 'h10', 'h12'],
  ]);
  const [da, db, dc] = sAll.players;
  applyGameAction(sAll, da.id, { type: 'defend', ids: ['s14'] });
  applyGameAction(sAll, db.id, { type: 'defend', ids: db.hand.slice(0, 5).map(x => x.id) });
  applyGameAction(sAll, dc.id, { type: 'defend', ids: ['h2', 'h4'] });
  assert.equal(sAll.phase, 'result');
  assert.equal(sAll.result.allDefend, true);
  assert.equal(sAll.result.winner, db.id);
  assert.equal(da.chips, 28);
  assert.equal(dc.chips, 27);
  assert.equal(db.chips, 35);
  assertConserved(sAll, 90);
});

test('blood draft adds face-up temp cards to hand (purged if unplayed), plays within 6-card cap, and triggers fold bounty', () => {
  const state = createMatch(members.slice(0, 3), { chips: 30, vanguard: 0, river: 0, stages: [{ from: 1, ante: 1, mult: 2 }] });
  rigHands(state, [
    ['s14', 'c14', 'h14', 's9', 'c9', 'h2'],
    ['d2', 'c3', 'h4', 'd5', 'c7', 'h8'],
    ['d3', 's4', 'd6', 's7', 'd8', 'c10'],
  ]);
  const [a, b, c] = state.players;
  const pickLast = id => {
    const idx = state.deck.findIndex(x => x.id === id);
    const [card] = state.deck.splice(idx, 1);
    state.deck.push(card);
  };
  pickLast('d10');
  pickLast('h5');
  applyGameAction(state, a.id, play(['s14', 'c14', 'h14', 's9', 'c9'], 2));
  applyGameAction(state, b.id, play(['d2'], 2));
  applyGameAction(state, c.id, action('fold'));
  applyGameAction(state, a.id, action('draft'));
  assert.equal(state.turn, 0);
  assert.equal(a.drafts, 1);
  assert.equal(a.draftCost, 4);
  assert.equal(a.field.length, 5);
  assert.equal(a.hand.filter(card => card.temp).length, 1);
  const visHand1 = playerView(state, b.id).players.find(p => p.id === a.id).hand;
  assert.equal(visHand1.filter(card => card.revealedHand && !card.hidden).length, 1);
  assert.equal(visHand1.filter(card => card.hidden).length, 1);
  applyGameAction(state, a.id, action('draft'));
  assert.equal(state.turn, 0);
  assert.equal(a.drafts, 2);
  rejectUnchanged(state, a.id, action('draft'));
  applyGameAction(state, a.id, play(['d10'], 10));
  assert.equal(a.field.length, 6);
  assert.equal(a.bet, 12);
  assert.equal(a.field.at(-1).temp, undefined);
  applyGameAction(state, b.id, action('fold'));
  assert.equal(state.phase, 'result');
  assert.equal(state.result.mode, 'fold');
  assert.equal(state.result.flexShow, true);
  assert.equal(state.result.fleeBounty, 1);
  assert.equal(state.result.flexPot, 2);
  assert.equal(playerView(state, b.id).players.find(p => p.id === a.id).ev.type, 13);
  assertConserved(state, 90);
  applyGameAction(state, a.id, action('ready'));
  applyGameAction(state, b.id, action('ready'));
  applyGameAction(state, c.id, action('ready'));
  assert.equal(state.round, 2);
  assert.equal(a.keptCount, 1);
  assert(a.hand.every(card => !card.temp));
  assertConserved(state, 90);
});
