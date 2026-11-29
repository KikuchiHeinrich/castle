import { randomInt } from 'node:crypto';
import {
  DEFAULT_STAGES, best, cardTxt, cmpEv, commitPlay, decider, execPrep,
  playTerms, settleChips, startRoundRules,
} from './game-source.generated.js';

const SEAT_HUES = [42, 205, 28, 150];
const HTML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHTML = text => text.replace(/[&<>"']/g, symbol => HTML_ENTITIES[symbol]);
const inRange = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const livingPlayers = state => state.players.filter(p => !p.out);
const livePlayers = state => state.players.filter(p => !p.out && !p.folded);
const maxBet = state => Math.max(0, ...livePlayers(state).map(p => p.bet));

export class GameRuleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GameRuleError';
    this.code = code;
  }
}

function record(state, who, text) {
  state.log.unshift({ who: escapeHTML(who), text });
  if (state.log.length > 30) state.log.pop();
}

function shuffle(cards) {
  const deck = cards.map(card => ({ ...card }));
  for (let index = deck.length - 1; index > 0; index--) {
    const other = randomInt(index + 1);
    [deck[index], deck[other]] = [deck[other], deck[index]];
  }
  return deck;
}

function startRound(state) {
  const living = livingPlayers(state);
  for (const p of living) {
    p.ev = null;
    p.delta = 0;
  }
  startRoundRules(state, living, shuffle);
  record(state, '', `第 ${state.round} 回合（阶段 ${state.stageRoman}），底注 ${state.ante}`);
}

function matchConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new GameRuleError('INVALID_CONFIG', '房间设置无效');
  }
  const { chips = 30, stages = DEFAULT_STAGES() } = config;
  if (!inRange(chips, 8, 200) || !Array.isArray(stages) || stages.length < 1 || stages.length > 3) {
    throw new GameRuleError('INVALID_CONFIG', '起始筹码或战火阶段无效');
  }
  let previous = 0;
  const validatedStages = [];
  for (const stage of stages) {
    if (!stage || !inRange(stage.from, previous + 1, 50) || !inRange(stage.ante, 1, 10) ||
        !inRange(stage.mult, 1, 3) || (previous === 0 && stage.from !== 1)) {
      throw new GameRuleError('INVALID_CONFIG', '阶段的起始回合、底注或倍数无效');
    }
    const { from, ante, mult } = stage;
    validatedStages.push({ from, ante, mult });
    previous = from;
  }
  return { chips, stages: validatedStages };
}

export function createMatch(members, config = {}) {
  if (!Array.isArray(members) || members.length < 2 || members.length > 4) {
    throw new GameRuleError('INVALID_MEMBERS', '对局需要 2 到 4 位玩家');
  }
  const { chips, stages } = matchConfig(config);
  const ids = new Set();
  const players = Array.from(members, (member, seat) => {
    if (!member || typeof member.id !== 'string' || !member.id || ids.has(member.id) ||
        typeof member.nickname !== 'string' || !member.nickname.trim()) {
      throw new GameRuleError('INVALID_MEMBERS', '玩家身份或昵称无效');
    }
    const { id, nickname: name } = member;
    const avatarId = ['knight', 'archer', 'mage', 'healer'].includes(member.avatarId) ? member.avatarId : null;
    const avatarUrl = typeof member.avatarUrl === 'string' && member.avatarUrl.length <= 2048
      && /^https:\/\/(?:[a-z0-9-]+\.)*googleusercontent\.com\//i.test(member.avatarUrl) ? member.avatarUrl : null;
    ids.add(id);
    return {
      id, name, avatarId: avatarId || (member.provider === 'google' ? null : 'knight'), avatarUrl,
      ch: String.fromCodePoint(name.codePointAt(0)), h: SEAT_HUES[seat],
      chips, hand: [], out: false, ev: null, delta: 0,
      stats: { wins: 0, bestType: 0, maxPot: 0, knockouts: 0 },
    };
  });
  const state = { players, stages, round: 0, log: [], champion: null };
  startRound(state);
  return state;
}

function ownedCards(player, ids, min, max) {
  if (!Array.isArray(ids) || ids.length < min || ids.length > max || new Set(ids).size !== ids.length) {
    throw new GameRuleError('INVALID_ACTION', '请选择有效且不重复的手牌');
  }
  return Array.from(ids, id => {
    const card = typeof id === 'string' && player.hand.find(candidate => candidate.id === id);
    if (!card) throw new GameRuleError('INVALID_ACTION', '所选牌不在你的手牌里');
    return card;
  });
}

function play(state, player, action) {
  const { ids, extra, allIn } = action;
  const cards = ownedCards(player, ids, 0, 6);
  if (!inRange(extra, 0, player.chips) || typeof allIn !== 'boolean' ||
      (allIn && extra !== player.chips)) {
    throw new GameRuleError('INVALID_ACTION', '投入筹码或全押金额无效');
  }
  const terms = playTerms(state, player, cards, extra, allIn, maxBet(state));
  if (!terms) throw new GameRuleError('INVALID_ACTION', '投入或所选牌不满足当前押注条件');

  commitPlay(state, player, cards, ids, extra, terms);
  const messages = [];
  if (cards.length) {
    const batch = player.batches.at(-1);
    const verb = player.batches.length === 1 ? '打出' : '加牌';
    const publicCard = batch.reveal ? `公开 <em>${cardTxt(batch.cards[0])}</em>` : '暗扣';
    messages.push(`${verb} ${cards.length} 张，${publicCard}`);
  }
  if (terms.allInOk) {
    messages.push(`<em>背水一战</em>${extra > 0 ? `（全押 ${extra}）` : ''}`);
  } else if (extra > 0) {
    if (cards.length) messages.push(`投入 ${extra}（累计 ${player.bet}）`);
    else messages.push(terms.raised ? `加注到 <em>${player.bet}</em>` : `跟注，补 ${extra}`);
  }
  record(state, player.name, messages.join('，'));
}

function finishRound(state, winner, mode, rows, step, second) {
  const amounts = settleChips(state, winner, mode, rows);
  for (const p of livingPlayers(state)) {
    if (p === winner) p.stats.wins++;
    p.stats.maxPot = Math.max(p.stats.maxPot, amounts.mainPot + amounts.multPot);
    if (p.ev) p.stats.bestType = Math.max(p.stats.bestType, p.ev.type);
  }
  state.phase = 'result';
  state.result = {
    mode, winner: winner.id, rows: rows.map(p => p.id), step, second: second?.id ?? null, ...amounts,
  };
  const bonus = amounts.multPot ? `（${amounts.bonus.badge}）` : '';
  record(state, '', `${escapeHTML(winner.name)} 拿走奖池 ${amounts.pot}${bonus}`);
}

function advance(state) {
  const live = livePlayers(state);
  if (live.length === 1) {
    const [winner] = live;
    winner.ev = best(winner.field);
    finishRound(state, winner, 'fold', [winner, ...livingPlayers(state).filter(p => p !== winner)], 0, null);
    return;
  }
  const count = state.players.length;
  for (let offset = 1; offset <= count; offset++) {
    const index = (state.turn + offset) % count;
    const player = state.players[index];
    if (!player.out && !player.folded && !player.agreed) {
      state.turn = index;
      return;
    }
  }

  for (const p of live) p.ev = best(p.field);
  live.sort((a, b) => cmpEv(b.ev, a.ev));
  const [winner, second] = live;
  const rows = [...live, ...livingPlayers(state).filter(p => p.folded)];
  finishRound(state, winner, 'show', rows, decider(winner.ev, second.ev), second);
}

function ready(state, player) {
  if (state.phase !== 'result') throw new GameRuleError('INVALID_PHASE', '结算后才能准备');
  if (player.out || player.chips <= 0) throw new GameRuleError('NOT_ELIGIBLE', '已出局玩家可继续观战');
  player.ready = true;
  const living = livingPlayers(state);
  const survivors = living.filter(p => p.chips > 0);
  if (!survivors.every(p => p.ready)) return;

  for (const p of living) {
    if (p.chips === 0) p.out = true;
    p.stats.knockouts += living.length - survivors.length - Number(p.out);
  }
  if (survivors.length <= 1) {
    state.phase = 'over';
    state.champion = survivors[0]?.id ?? null;
    return;
  }

  for (const p of living) {
    if (!p.out) continue;
    Object.assign(p, {
      hand: [], field: [], batches: [], ev: null,
      bet: 0, paid: 0, prepCost: 0, prepped: false, extraPaid: 0,
      allIn: false, refund: 0, sideWin: 0, folded: false, agreed: false, ready: false,
      raises: 0, delta: 0, start: 0,
    });
  }
  startRound(state);
}

export function applyGameAction(state, playerId, action) {
  const player = state.players.find(p => p.id === playerId);
  if (!player) throw new GameRuleError('PLAYER_NOT_FOUND', '玩家不在当前对局中');
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    throw new GameRuleError('INVALID_ACTION', '游戏操作无效');
  }
  if (action.type === 'ready') {
    ready(state, player);
    return state;
  }
  if (state.phase !== 'bet') throw new GameRuleError('INVALID_PHASE', '当前阶段无法出牌');
  if (player.out || player.folded || player.agreed) throw new GameRuleError('NOT_ELIGIBLE', '当前无法操作');
  if (state.players[state.turn] !== player) throw new GameRuleError('NOT_YOUR_TURN', '还没轮到你');

  switch (action.type) {
    case 'prep':
      ownedCards(player, action.ids, 1, 2);
      if (!execPrep(state, player, action.ids, (who, message) => record(state, who, message))) {
        throw new GameRuleError('INVALID_ACTION', '当前无法整备这些手牌');
      }
      return state;
    case 'play':
      play(state, player, action);
      break;
    case 'agree':
      if (!player.field.length || player.bet < maxBet(state)) {
        throw new GameRuleError('INVALID_ACTION', '出征并跟足押注后才能开战');
      }
      player.agreed = true;
      record(state, player.name, '同意摊牌');
      break;
    case 'fold':
      player.folded = true;
      player.agreed = false;
      record(state, player.name, '弃牌退出');
      break;
    default:
      throw new GameRuleError('INVALID_ACTION', '未知游戏操作');
  }
  advance(state);
  return state;
}

const hiddenCard = (round, seat, zone, index) => ({ hidden: true, id: `hidden-${round}-${seat}-${zone}-${index}` });

function visiblePlayer(state, player, seat, playerId) {
  const own = player.id === playerId;
  const show = state.result?.mode === 'show' && !player.folded && state.result.rows.includes(player.id);
  const revealField = own || show;
  const batches = revealField ? player.batches : player.batches.map(({ cards, reveal }, batchIndex) => ({
    reveal,
    cards: cards.map((card, index) => card.id === reveal
      ? card
      : hiddenCard(state.round, seat, `batch-${batchIndex}`, index)),
  }));
  const hand = own ? player.hand : player.hand.map((_, index) => hiddenCard(state.round, seat, 'hand', index));
  return {
    id: player.id, name: player.name,
    avatarId: Object.hasOwn(player, 'avatarId') ? player.avatarId : 'knight', avatarUrl: player.avatarUrl ?? null,
    ch: player.ch, h: player.h, human: own,
    chips: player.chips, hand, field: revealField ? player.field : batches.flatMap(batch => batch.cards), batches,
    bet: player.bet, paid: player.paid, prepCost: player.prepCost, prepped: player.prepped,
    extraPaid: player.extraPaid, allIn: player.allIn, refund: player.refund, sideWin: player.sideWin,
    folded: player.folded, agreed: player.agreed, ready: player.ready, out: player.out,
    raises: player.raises, delta: player.delta, start: player.start, ev: revealField ? player.ev : null,
  };
}

export function playerView(state, playerId) {
  const viewer = state.players.find(p => p.id === playerId);
  if (!viewer) throw new GameRuleError('PLAYER_NOT_FOUND', '玩家不在当前对局中');
  return structuredClone({
    players: state.players.map((p, seat) => visiblePlayer(state, p, seat, playerId)),
    stages: state.stages, stage: state.stage, stageRoman: state.stageRoman, mult: state.mult, ante: state.ante,
    round: state.round, pot: state.pot, turn: state.turn, phase: state.phase, deckCount: state.deck.length,
    log: state.log, result: state.result, stats: viewer.stats, champion: state.champion,
  });
}
