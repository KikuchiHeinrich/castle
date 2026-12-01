import {applyGameAction, createMatch, GameRuleError, playerView} from './game.js';
import {digest, encoder, MAX_MESSAGE_BYTES, randomToken, RequestError} from './protocol.js';

const LOBBY_IDLE_MS = 30 * 60_000;
const EMPTY_LOBBY_MS = 2 * 60_000;
const MATCH_IDLE_MS = 12 * 60 * 60_000;
const TICKET_MS = 30_000;
const DISCONNECT_MS = 60_000;
const COMMAND_HISTORY = 64;
const MAX_TICKETS = 48;
const MAX_SOCKET_MESSAGES = 30;
const playTypes = new Set(['play', 'prep', 'defend', 'draft', 'agree', 'fold', 'ready']);

const memberFor = (room, playerId) => room.members.find(member => member.id === playerId);
const roomMissing = () => new RequestError(404, 'ROOM_NOT_FOUND', '房间不存在或已过期');
const roomError = (code, message) => new RequestError(409, code, message);

function newMember(profile, now) {
  return {...profile, ready: false, connectionId: null, disconnectedAt: now};
}

function moveHost(room, departing = null) {
  const current = memberFor(room, room.hostId);
  if (current && current.id !== departing) return;
  const candidates = room.members.filter(member => member.id !== departing);
  const connected = candidates.filter(member => member.connectionId);
  const successor = connected.find(member => !room.game?.players.find(player => player.id === member.id)?.out)
    || connected[0] || candidates[0];
  room.hostId = successor?.id ?? current?.id ?? null;
}

function joinable(room, profile) {
  if (memberFor(room, profile.id)) return;
  if (room.status !== 'lobby') throw roomError('ROOM_IN_PROGRESS', '牌局已开始，仅原座位可重连');
  if (room.members.length >= room.config.capacity) throw roomError('ROOM_FULL', '房间人数已满');
}

function refreshExpiry(room, now) {
  const live = room.members.some(member => member.connectionId);
  room.expiresAt = now + (room.status === 'lobby' ? (live ? LOBBY_IDLE_MS : EMPTY_LOBBY_MS) : MATCH_IDLE_MS);
}

function timedAction(room) {
  const game = room.game;
  if (room.status !== 'playing' || !room.members.some(member => member.connectionId)) return null;
  if (game.phase === 'bet') {
    const player = game.players[game.turn];
    if (!memberFor(room, player.id)?.connectionId) {
      return {key: `fold/${game.round}/${game.turn}`, actions: [{playerId: player.id, type: 'fold'}]};
    }
  }
  if (game.phase === 'result') {
    const actions = game.players.filter(player => !player.out && player.chips > 0 && !player.ready
      && !memberFor(room, player.id)?.connectionId).map(player => ({playerId: player.id, type: 'ready'}));
    if (actions.length) return {key: `ready/${game.round}/${actions.map(action => action.playerId).join('/')}`, actions};
  }
  return null;
}

function updateTurnDeadline(room, now, timeout) {
  const target = timedAction(room);
  if (!target) room.turnDeadline = null;
  else if (room.turnDeadline?.key !== target.key) room.turnDeadline = {key: target.key, at: now + timeout};
}

function nextAlarm(room) {
  const alarms = [room.expiresAt];
  if (room.turnDeadline) alarms.push(room.turnDeadline.at);
  if (room.status === 'lobby') {
    for (const member of room.members) if (!member.connectionId) alarms.push(member.disconnectedAt + EMPTY_LOBBY_MS);
  }
  return Math.min(...alarms);
}

function moveOfflineHost(room) {
  const host = memberFor(room, room.hostId);
  if (room.status === 'over' && !host?.connectionId && room.members.some(member => member.connectionId)) {
    moveHost(room, host?.id);
  }
}

function finishGameMutation(room) {
  if (room.game.phase === 'over') {
    room.status = 'over';
    moveOfflineHost(room);
  }
}

function wireState(room, playerId) {
  const portraits = new Map(room.members.map(member => [member.id, {
    avatarId: member.provider === 'google' ? null : member.avatarId || 'knight',
    avatarUrl: member.provider === 'google' ? member.avatarUrl || null : null,
  }]));
  const game = room.game ? playerView(room.game, playerId) : null;
  if (game) for (const player of game.players) Object.assign(player, portraits.get(player.id) || {});
  return {
    type: 'state', revision: room.revision,
    room: {
      code: room.code, hostId: room.hostId, status: room.status, config: room.config,
      championId: room.game?.champion || null,
      members: room.members.map(({id, nickname, provider, avatarId, avatarUrl, connectionId, ready}) =>
        ({id, nickname, provider, avatarId: avatarId || (provider === 'google' ? null : 'knight'),
          avatarUrl: provider === 'google' ? avatarUrl || null : null, connected: !!connectionId, ready}))
    },
    game,
    you: playerId
  };
}

function send(channel, message) {
  try { channel.send(JSON.stringify(message)); } catch {}
}

function close(channel, code, reason) {
  try { channel.close(code, reason); } catch {}
}

export function roomListing(room, now = Date.now()) {
  if (!room || room.config?.public !== true || room.status !== 'lobby') return null;
  if (!(now < room.expiresAt) || room.members.length >= room.config.capacity) return null;
  if (!room.members.some(member => member.connectionId)) return null;
  return {
    code: room.code,
    players: room.members.length,
    capacity: room.config.capacity,
    chips: room.config.chips,
    expiresAt: room.expiresAt,
    updatedAt: now
  };
}

export class Room {
  constructor({store, sockets, now = Date.now, disconnectMs = DISCONNECT_MS, onListing = null}) {
    this.store = store;
    this.sockets = sockets;
    this.now = now;
    this.disconnectMs = disconnectMs;
    this.onListing = onListing;
    this.lastListingKey = undefined;
    this.pending = Promise.resolve();
    this.current = undefined;
    this.rates = new Map();
  }

  enqueue(operation) {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  async commit(next) {
    const code = next?.code || this.current?.code;
    await this.store.save(next, next ? nextAlarm(next) : null);
    this.current = next;
    if (this.onListing && code) {
      const listing = roomListing(next, this.now());
      const key = listing ? JSON.stringify([listing.code, listing.players, listing.capacity, listing.chips, listing.expiresAt]) : '';
      if (key !== this.lastListingKey) {
        this.lastListingKey = key;
        Promise.resolve(this.onListing(code, listing)).catch(() => {});
      }
    }
  }

  async refresh() {
    if (this.current === undefined) this.current = await this.store.load() || null;
    const room = this.current;
    if (!room) return null;
    const now = this.now();
    const sockets = this.sockets();
    if (now >= room.expiresAt) {
      await this.commit(null);
      for (const channel of sockets) {
        send(channel, {type: 'error', code: 'ROOM_NOT_FOUND', message: '房间已过期'});
        close(channel, 4004, 'Room expired');
      }
      return null;
    }
    const live = new Set(sockets.map(channel => channel.meta.connectionId));
    const missing = room.members.filter(member => member.connectionId && !live.has(member.connectionId));
    const staleLobbySeat = room.status === 'lobby' && room.members.some(member =>
      !member.connectionId && now >= member.disconnectedAt + EMPTY_LOBBY_MS);
    if (!missing.length && !staleLobbySeat) return room;
    const next = structuredClone(room);
    for (const member of missing) {
      const disconnected = memberFor(next, member.id);
      disconnected.connectionId = null;
      disconnected.disconnectedAt = now;
      if (next.status === 'lobby') disconnected.ready = false;
      this.rates.delete(member.connectionId);
    }
    if (staleLobbySeat) {
      next.members = next.members.filter(member => member.connectionId || now < member.disconnectedAt + EMPTY_LOBBY_MS);
      moveHost(next);
    }
    moveOfflineHost(next);
    if (missing.length) refreshExpiry(next, now);
    updateTurnDeadline(next, now, this.disconnectMs);
    next.revision++;
    await this.commit(next);
    this.broadcast();
    return next;
  }

  create({code, profile, config}) {
    return this.enqueue(async () => {
      if (await this.refresh()) return false;
      const now = this.now();
      const next = {
        code, config, hostId: profile.id, status: 'lobby', game: null, revision: 0,
        members: [newMember(profile, now)], tickets: [], commands: [], turnDeadline: null
      };
      refreshExpiry(next, now);
      await this.commit(next);
      return true;
    });
  }

  issueTicket({profile, origin}) {
    return this.enqueue(async () => {
      const room = await this.refresh();
      if (!room) throw roomMissing();
      joinable(room, profile);
      const now = this.now();
      const ticket = randomToken();
      const next = structuredClone(room);
      const pending = next.tickets.filter(entry => entry.expiresAt > now);
      const own = pending.filter(entry => entry.profile.id === profile.id);
      next.tickets = pending.filter(entry => !own.slice(0, -3).includes(entry)).slice(-(MAX_TICKETS - 1));
      next.tickets.push({hash: await digest(ticket), profile, origin, expiresAt: now + TICKET_MS});
      await this.commit(next);
      return {ticket};
    });
  }

  connect({ticket, origin}, accept) {
    return this.enqueue(async () => {
      const room = await this.refresh();
      if (!room) throw roomMissing();
      const now = this.now();
      const hash = await digest(ticket);
      const entry = room.tickets.find(candidate => candidate.hash === hash && candidate.origin === origin && candidate.expiresAt > now);
      if (!entry) throw new RequestError(401, 'TICKET_INVALID', '房间连接凭证已失效');
      const next = structuredClone(room);
      next.tickets = next.tickets.filter(candidate => candidate.hash !== hash && candidate.expiresAt > now);
      try {
        joinable(room, entry.profile);
      } catch (error) {
        await this.commit(next);
        throw error;
      }
      const {profile} = entry;
      let member = memberFor(next, profile.id);
      if (!member) {
        member = newMember(profile, now);
        next.members.push(member);
        moveHost(next);
      }
      if (next.status === 'lobby') member.nickname = profile.nickname;
      member.avatarId = profile.provider === 'guest' ? profile.avatarId || member.avatarId || 'knight' : null;
      member.avatarUrl = profile.provider === 'google' ? profile.avatarUrl || member.avatarUrl || null : null;

      const oldId = member.connectionId;
      const replaced = this.sockets().find(channel => channel.meta.connectionId === oldId);
      const connectionId = crypto.randomUUID();
      member.connectionId = connectionId;
      member.disconnectedAt = null;
      moveOfflineHost(next);
      refreshExpiry(next, now);
      updateTurnDeadline(next, now, this.disconnectMs);
      next.revision++;
      const channel = await accept({playerId: profile.id, connectionId});
      try {
        await this.commit(next);
      } catch (error) {
        close(channel, 1011, 'Could not save connection');
        throw error;
      }
      if (replaced) {
        this.rates.delete(oldId);
        send(replaced, {type: 'error', code: 'CONNECTION_REPLACED', message: '此账号已从其他页面连接房间'});
        close(replaced, 4001, 'Connection replaced');
      }
      this.broadcast();
    });
  }

  disconnect(connectionId) {
    this.rates.delete(connectionId);
    return this.enqueue(() => this.refresh());
  }

  alarm() {
    return this.enqueue(async () => {
      const room = await this.refresh();
      if (!room?.turnDeadline || this.now() < room.turnDeadline.at) return;
      const target = timedAction(room);
      if (!target) return;
      const next = structuredClone(room);
      for (const {playerId, type} of target.actions) applyGameAction(next.game, playerId, {type});
      finishGameMutation(next);
      const now = this.now();
      refreshExpiry(next, now);
      updateTurnDeadline(next, now, this.disconnectMs);
      next.revision++;
      await this.commit(next);
      this.broadcast();
    });
  }

  broadcast() {
    for (const channel of this.sockets()) {
      const {playerId, connectionId} = channel.meta;
      if (memberFor(this.current, playerId)?.connectionId === connectionId) send(channel, wireState(this.current, playerId));
    }
  }

  message(channel, data) {
    const {connectionId} = channel.meta;
    const window = Math.floor(this.now() / 10_000);
    const rate = this.rates.get(connectionId);
    const count = rate?.window === window ? rate.count + 1 : 1;
    this.rates.set(connectionId, {window, count});
    if (count > MAX_SOCKET_MESSAGES) {
      if (count === MAX_SOCKET_MESSAGES + 1) {
        send(channel, {type: 'error', code: 'RATE_LIMITED', message: '操作过于频繁，请重新连接'});
        close(channel, 1008, 'Rate limit');
      }
      return Promise.resolve();
    }
    if (typeof data !== 'string' || data.length > MAX_MESSAGE_BYTES || encoder.encode(data).byteLength > MAX_MESSAGE_BYTES) {
      close(channel, 1009, 'Invalid message size');
      return Promise.resolve();
    }
    return this.enqueue(() => this.applyCommand(channel, data));
  }

  async applyCommand(channel, data) {
    const {playerId, connectionId} = channel.meta;
    let commandId;
    try {
      const room = await this.refresh();
      if (!room) throw roomMissing();
      if (memberFor(room, playerId)?.connectionId !== connectionId) return;
      let command;
      try { command = JSON.parse(data); } catch {}
      if (!command || typeof command !== 'object' || !/^[A-Za-z0-9_-]{1,72}$/.test(command.id || '')
        || typeof command.id !== 'string' || !Number.isSafeInteger(command.revision) || command.revision < 0) {
        throw new RequestError(400, 'INVALID_COMMAND', '操作格式有误');
      }
      commandId = command.id;
      const previous = room.commands.find(entry => entry.id === commandId && entry.playerId === playerId);
      if (previous) {
        send(channel, {type: 'ack', id: commandId, revision: previous.revision});
        return;
      }
      if (command.revision !== room.revision) {
        send(channel, wireState(room, playerId));
        throw roomError('STALE_REVISION', '房间状态已更新，请确认后重试');
      }
      const now = this.now();
      const next = structuredClone(room);
      applyRoomCommand(next, memberFor(next, playerId), command, now);
      refreshExpiry(next, now);
      updateTurnDeadline(next, now, this.disconnectMs);
      next.revision++;
      next.commands.push({id: commandId, playerId, revision: next.revision});
      if (next.commands.length > COMMAND_HISTORY) next.commands.shift();
      if (next.members.length) {
        await this.commit(next);
        this.broadcast();
      } else {
        await this.commit(null);
      }
      send(channel, {type: 'ack', id: commandId, revision: next.revision});
      if (command.type === 'leave') {
        this.rates.delete(connectionId);
        close(channel, 1000, 'Left room');
      }
    } catch (error) {
      const publicError = error instanceof RequestError || error instanceof GameRuleError;
      send(channel, {
        type: 'error', id: commandId, code: publicError ? error.code : 'SERVER_ERROR',
        message: publicError ? error.message : '操作暂时失败，请重试'
      });
    }
  }
}

function applyRoomCommand(room, member, command, now) {
  if (command.type === 'leave') {
    const player = room.game?.players.find(value => value.id === member.id);
    if (room.status !== 'playing' || player?.out || (room.game.phase === 'result' && player?.chips === 0)) {
      room.members = room.members.filter(value => value.id !== member.id);
    } else {
      member.connectionId = null;
      member.disconnectedAt = now;
    }
    room.tickets = room.tickets.filter(entry => entry.profile.id !== member.id);
    moveHost(room, member.id);
    return;
  }
  if (command.type === 'start' || command.type === 'rematch') {
    if (room.hostId !== member.id) throw roomError('HOST_ONLY', '仅房主可执行此操作');
    if (command.type === 'rematch') {
      if (room.status !== 'over') throw roomError('INVALID_PHASE', '牌局结束后可开启新一局');
      room.game = null;
      room.status = 'lobby';
      room.members = room.members.filter(value => value.connectionId);
      room.members.forEach(value => { value.ready = false; });
      return;
    }
    if (room.status !== 'lobby' || room.members.length < 2
      || room.members.some(value => !value.connectionId || !value.ready)) {
      throw roomError('NOT_READY', '至少两位玩家入座，所有玩家准备后即可开始');
    }
    room.game = createMatch(room.members, room.config);
    room.status = 'playing';
    room.members.forEach(value => { value.ready = false; });
    return;
  }
  if (room.status === 'lobby' && command.type === 'ready') {
    member.ready = typeof command.ready === 'boolean' ? command.ready : !member.ready;
    return;
  }
  if (room.status !== 'playing' || !playTypes.has(command.type)) throw roomError('INVALID_PHASE', '当前无法执行此操作');
  const {type, ids, boardIds, pickReveal, extra, allIn} = command;
  applyGameAction(room.game, member.id, {type, ids, boardIds, pickReveal, extra, allIn});
  finishGameMutation(room);
}
