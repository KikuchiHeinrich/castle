import { randomInt } from 'node:crypto';
import {
  DEFAULT_STAGES, cardTxt, commitPlay, execDefend, execDraft, execPrep,
  flipRiverRules, maxBet, playTerms, settleChips, startRoundRules,
} from './game-source.generated.js';

const SEAT_HUES = [42, 205, 28, 150];
const HTML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHTML = text => text.replace(/[&<>"']/g, symbol => HTML_ENTITIES[symbol]);
const inRange = (n, min, max) => Number.isSafeInteger(n) && n >= min && n <= max;
const livingPlayers = state => state.players.filter(p => !p.out);
const livePlayers = state => state.players.filter(p => !p.out && !p.folded);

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
  const { chips = 30, stages = DEFAULT_STAGES(), vanguard = 1, river = 1 } = config;
  if (!inRange(chips, 8, 200) || !inRange(vanguard, 0, 2) || !inRange(river, 0, 2) ||
      !Array.isArray(stages) || stages.length < 1 || stages.length > 3) {
    throw new GameRuleError('INVALID_CONFIG', '起始筹码、公共牌或战火阶段无效');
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
  return { chips, stages: validatedStages, vanguard, river };
}

export function createMatch(members, config = {}) {
  if (!Array.isArray(members) || members.length < 2 || members.length > 4) {
    throw new GameRuleError('INVALID_MEMBERS', '对局需要 2 到 4 位玩家');
  }
  const { chips, stages, vanguard, river } = matchConfig(config);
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
      privCount: 0, keptCount: 0, draftCost: 0, drafts: 0, defFee: 0, defending: false, fleePaid: 0,
      stats: { wins: 0, bestType: 0, maxPot: 0, knockouts: 0 },
    };
  });
  const state = {
    players, stages, vanguardCfg: vanguard, riverCfg: river,
    round: 0, roundLivingCount: players.length, board: [], riverCards: [], riverRevealed: river === 0,
    log: [], champion: null,
  };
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

function claimableBoardSlots(state, player, boardIds = []) {
  if (!Array.isArray(boardIds) || new Set(boardIds).size !== boardIds.length || boardIds.length > 4) {
    throw new GameRuleError('INVALID_ACTION', '所选公共牌无效');
  }
  return Array.from(boardIds, id => {
    const slot = typeof id === 'string' && state.board.find(s => s.id === id && s.source === 'vanguard' && !s.users.includes(player.id));
    if (!slot) throw new GameRuleError('INVALID_ACTION', '该公共牌不可选用或你已复制');
    return slot;
  });
}

function play(state, player, action) {
  const { ids, boardIds = [], pickReveal = null, extra, allIn } = action;
  const cards = ownedCards(player, ids, 0, 6);
  const bSlots = claimableBoardSlots(state, player, boardIds);
  if (pickReveal !== null && typeof pickReveal !== 'string') {
    throw new GameRuleError('INVALID_ACTION', '明牌选择无效');
  }
  if (!inRange(extra, 0, player.chips) || typeof allIn !== 'boolean' ||
      (allIn && extra !== player.chips)) {
    throw new GameRuleError('INVALID_ACTION', '投入筹码或全押金额无效');
  }
  const terms = playTerms(state, player, cards, bSlots, extra, allIn, maxBet(state));
  if (!terms) throw new GameRuleError('INVALID_ACTION', '投入或所选牌不满足当前押注条件');

  const hadHand = player.batches.some(b => b.kind !== 'board' && b.kind !== 'draft');
  commitPlay(state, player, cards, bSlots, ids, extra, terms, pickReveal);
  const messages = [];
  if (cards.length) {
    const batch = player.batches.filter(b => b.kind === 'hand').at(-1);
    const revs = batch ? batch.reveals : [];
    const verb = !hadHand ? '打出' : '加牌';
    const publicCard = revs.length ? `公开 <em>${revs.map(id => cardTxt(cards.find(c => c.id === id))).join(' ')}</em>` : '暗扣';
    messages.push(`${verb} ${cards.length} 张，${publicCard}`);
  }
  if (bSlots.length) {
    messages.push(`选用援军 <em>${bSlots.map(sl => cardTxt(sl.card)).join(' ')}</em>`);
  }
  if (terms.allInOk) {
    messages.push(`<em>背水一战</em>${extra > 0 ? `（全押 ${extra}）` : ''}`);
  } else if (extra > 0) {
    if (!cards.length && !bSlots.length) messages.push(terms.raised ? `加注到 <em>${player.bet}</em>` : `跟注，补 ${extra}`);
    else messages.push(`投入 ${extra}（累计 ${player.bet}）`);
  }
  record(state, player.name, messages.join('，'));
}

function finishRound(state, mode) {
  const res = settleChips(state, mode);
  for (const p of livingPlayers(state)) {
    const wonAny = p === res.winner || p === res.betWinner || p === res.taxWinner;
    if (wonAny) p.stats.wins++;
    p.stats.maxPot = Math.max(p.stats.maxPot, res.mainPot + res.multPot + res.flexPot);
    if (p.ev) p.stats.bestType = Math.max(p.stats.bestType, p.ev.type);
  }
  state.phase = 'result';
  state.result = {
    mode: res.mode,
    allDefend: res.allDefend,
    winner: res.winner.id,
    taxWinner: res.taxWinner?.id ?? null,
    betWinner: res.betWinner?.id ?? null,
    rows: res.rows.map(p => p.id),
    step: res.step,
    second: res.second?.id ?? null,
    pot: res.pot,
    basePot: res.basePot,
    mainPot: res.mainPot,
    taxPot: res.taxPot,
    betPot: res.betPot,
    multPot: res.multPot,
    flexPot: res.flexPot,
    fleeBounty: res.fleeBounty,
    flexShow: res.flexShow,
    bonus: res.bonus,
  };
  const bTxt = res.multPot ? `（${res.bonus.badge}）` : res.flexPot ? `（扬威 +${res.flexPot}）` : '';
  if (res.betWinner && res.taxWinner && res.taxWinner !== res.betWinner) {
    record(state, '', `${escapeHTML(res.taxWinner.name)} 守城赢税池 ${res.taxPot}，${escapeHTML(res.betWinner.name)} 赢战池` + bTxt);
  } else {
    record(state, '', `${escapeHTML(res.winner.name)} 拿走奖池 ${res.pot}` + bTxt);
  }
}

function advance(state) {
  const live = livePlayers(state);
  const warriors = live.filter(p => !p.defending);
  const defenders = live.filter(p => p.defending);
  if (warriors.length === 1 && defenders.length === 0) {
    finishRound(state, 'fold');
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
  if (!state.riverRevealed && state.riverCards && state.riverCards.length) {
    const flipped = flipRiverRules(state);
    if (flipped.length) {
      record(state, '', `翻开决胜河牌 ${flipped.map(sl => cardTxt(sl.card)).join(' ')}，已附加至全体未弃牌出战区`);
    }
    const actionable = warriors.filter(w => !w.allIn);
    if (actionable.length >= 2 || (actionable.length === 1 && defenders.length >= 1)) {
      const start = state.roundStarter || 0;
      for (let k = 0; k < count; k++) {
        const index = (start + k) % count;
        const player = state.players[index];
        if (!player.out && !player.folded && !player.agreed) {
          state.turn = index;
          return;
        }
      }
    }
  }
  finishRound(state, 'show');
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
      hand: [], field: [], batches: [], ev: null, privCount: 0, keptCount: 0,
      bet: 0, paid: 0, prepCost: 0, draftCost: 0, drafts: 0, defFee: 0,
      prepped: false, defending: false, extraPaid: 0, fleePaid: 0,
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
    case 'defend': {
      const handIds = ownedCards(player, action.ids, 1, 6).map(c => c.id);
      claimableBoardSlots(state, player, action.boardIds || []);
      const pickReveal = action.pickReveal ?? null;
      if (pickReveal !== null && typeof pickReveal !== 'string') {
        throw new GameRuleError('INVALID_ACTION', '明牌选择无效');
      }
      if (!execDefend(state, player, handIds, action.boardIds || [], pickReveal, (who, message) => record(state, who, message))) {
        throw new GameRuleError('INVALID_ACTION', '当前无法选择防守');
      }
      break;
    }
    case 'draft':
      if (!execDraft(state, player, (who, message) => record(state, who, message))) {
        throw new GameRuleError('INVALID_ACTION', '当前无法血战征召');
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
  const show = (state.result?.mode === 'show' && !player.folded && state.result.rows.includes(player.id))
    || (state.result?.mode === 'fold' && Boolean(state.result?.flexShow) && state.result.winner === player.id);
  const revealField = own || show;
  const batches = revealField ? player.batches : player.batches.map((b, batchIndex) => {
    const revSet = new Set(b.reveals || (b.reveal ? [b.reveal] : []));
    const kind = b.kind || 'hand';
    return {
      kind,
      source: b.source,
      reveal: b.reveal,
      reveals: b.reveals || (b.reveal ? [b.reveal] : []),
      cards: b.cards.map((card, index) => (kind === 'board' || kind === 'river' || revSet.has(card.id))
        ? card
        : hiddenCard(state.round, seat, `batch-${batchIndex}`, index)),
    };
  });
  const hand = own
    ? player.hand
    : player.hand.map((card, index) => (card.revealedHand ? card : hiddenCard(state.round, seat, 'hand', index)));
  return {
    id: player.id, name: player.name,
    avatarId: Object.hasOwn(player, 'avatarId') ? player.avatarId : 'knight', avatarUrl: player.avatarUrl ?? null,
    ch: player.ch, h: player.h, human: own,
    chips: player.chips, hand, field: revealField ? player.field : batches.flatMap(batch => batch.cards), batches,
    privCount: player.privCount || 0, keptCount: player.keptCount || 0,
    bet: player.bet, paid: player.paid, prepCost: player.prepCost, draftCost: player.draftCost || 0,
    drafts: player.drafts || 0, defFee: player.defFee || 0,
    prepped: player.prepped, defending: Boolean(player.defending),
    extraPaid: player.extraPaid, fleePaid: player.fleePaid || 0,
    allIn: player.allIn, refund: player.refund, sideWin: player.sideWin,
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
    vanguardCfg: state.vanguardCfg, riverCfg: state.riverCfg, roundLivingCount: state.roundLivingCount,
    board: state.board, riverCount: state.riverCards.length, riverRevealed: state.riverRevealed,
    round: state.round, pot: state.pot, turn: state.turn, phase: state.phase, deckCount: state.deck.length,
    log: state.log, result: state.result, stats: viewer.stats, champion: state.champion,
  });
}
