import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import WebSocket from 'ws';
import {startLocalServer} from './local.js';

const origin = 'http://localhost:8766';
const alternateOrigin = 'http://127.0.0.1:8766';

async function post(server, path, body, session, requestOrigin = origin) {
  const headers = {Origin: requestOrigin, 'Content-Type': 'application/json'};
  if (session) headers.Authorization = `Bearer ${session.token}`;
  const response = await fetch(`${server.url}/api${path}`, {method: 'POST', headers, body: JSON.stringify(body)});
  return {status: response.status, data: await response.json()};
}

async function guest(server, nickname, avatarId) {
  const result = await post(server, '/auth/guest', {nickname, ...(avatarId ? {avatarId} : {})});
  assert.equal(result.status, 200);
  return result.data;
}

test('guest avatar survives profile update and is presented consistently in the room and game', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'castle-avatar-'));
  const server = await startLocalServer({port: 0, dataDirectory});
  t.after(async () => {
    await server.close();
    await rm(dataDirectory, {recursive: true, force: true});
  });

  const host = await guest(server, '头像城主', 'archer');
  assert.equal(host.profile.avatarId, 'archer');
  const saved = await post(server, '/profile', {nickname: '头像城主', avatarId: 'mage'}, host);
  assert.equal(saved.status, 200);
  assert.equal(saved.data.profile.avatarId, 'mage');
  const restored = await post(server, '/profile', {nickname: '城主已改名'}, saved.data);
  assert.equal(restored.status, 200);
  assert.equal(restored.data.profile.avatarId, 'mage');

  const visitor = await guest(server, '头像旅人', 'healer');
  const created = await post(server, '/rooms', {config: {capacity: 2, chips: 18}}, restored.data);
  assert.equal(created.status, 200);
  const {code} = created.data;
  const first = connect(server, code, await ticket(server, code, restored.data));
  await roomState(first, state => state.room.members.length === 1);
  const second = connect(server, code, await ticket(server, code, visitor));
  const lobby = await roomState(first, state => state.room.members.length === 2);
  assert.deepEqual(lobby.room.members.map(member => member.avatarId), ['mage', 'healer']);
  await roomState(second, state => state.room.members.length === 2);

  assert.equal((await command(first, 'avatar-host-ready', 'ready', {ready: true})).type, 'ack');
  await roomState(second, state => state.room.members.find(member => member.id === restored.data.profile.id)?.ready);
  assert.equal((await command(second, 'avatar-visitor-ready', 'ready', {ready: true})).type, 'ack');
  await roomState(first, state => state.room.members.every(member => member.ready));
  assert.equal((await command(first, 'avatar-start', 'start')).type, 'ack');
  const game = await roomState(first, state => state.game?.phase === 'bet');
  assert.deepEqual(game.game.players.map(player => player.avatarId), ['mage', 'healer']);
  assert.deepEqual(game.room.members.map(member => member.avatarId), ['mage', 'healer']);
  first.socket.close();
  second.socket.close();
});

async function ticket(server, code, session, requestOrigin = origin) {
  const result = await post(server, `/rooms/${code}/ticket`, {}, session, requestOrigin);
  assert.equal(result.status, 200);
  return result.data.ticket;
}

function connect(server, code, token, socketOrigin = origin) {
  const socket = new WebSocket(`${server.url.replace(/^http/, 'ws')}/api/rooms/${code}/ws?ticket=${token}`, {origin: socketOrigin});
  const messages = [];
  let state;
  socket.on('error', () => {});
  socket.on('message', data => {
    const message = JSON.parse(data);
    messages.push(message);
    if (message.type === 'state') state = message;
  });
  return {
    socket,
    get state() { return state; },
    get messageCount() { return messages.length; },
    send(command) { socket.send(JSON.stringify(command)); },
    receive(predicate, from = 0) {
      const find = () => messages.slice(from).find(predicate);
      const received = find();
      if (received) return Promise.resolve(received);
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          socket.off('message', check);
          reject(new Error(`Expected message missing: ${JSON.stringify(messages.map(({type, code}) => ({type, code})))}`));
        }, 4000);
        function check() {
          const next = find();
          if (!next) return;
          clearTimeout(timeout);
          socket.off('message', check);
          resolve(next);
        }
        socket.on('message', check);
      });
    }
  };
}

function closed(peer, giveCode = null) {
  return new Promise(resolve => {
    peer.socket.once('close', resolve);
    if (giveCode !== null) peer.socket.close(giveCode);
  });
}

async function rejectedWebSocket(server, code, token, socketOrigin) {
  const peer = connect(server, code, token, socketOrigin);
  return new Promise((resolve, reject) => {
    peer.socket.once('open', () => {
      peer.socket.close();
      reject(new Error('Unexpected upgrade'));
    });
    peer.socket.once('unexpected-response', (_request, response) => {
      response.resume();
      resolve(response.statusCode);
    });
    peer.socket.once('error', reject);
  });
}

async function command(peer, id, type, args = {}) {
  peer.send({id, revision: peer.state.revision, type, ...args});
  return peer.receive(message => message.id === id && (message.type === 'ack' || message.type === 'error'));
}

const roomState = (peer, predicate) => peer.receive(message => message.type === 'state' && predicate(message));

test('two guests play with private hands, revision checks, replay-safe commands and recovery after restart', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'castle-test-'));
  let server;
  t.after(async () => {
    if (server) await server.close();
    await rm(dataDirectory, {recursive: true, force: true});
  });
  server = await startLocalServer({port: 0, dataDirectory});

  const config = await fetch(`${server.url}/api/config`, {headers: {Origin: origin}});
  assert.deepEqual(await config.json(), {googleClientId: null});
  assert.equal(config.headers.get('Access-Control-Allow-Origin'), origin);
  assert.equal((await post(server, '/auth/guest', {nickname: '甲'}, null, 'https://offline.example')).status, 403);
  assert.equal((await post(server, '/rooms', {}, null)).status, 401);
  const host = await guest(server, '王');
  const visitor = await guest(server, '骑士');
  const outsider = await guest(server, '来客');
  const created = await post(server, '/rooms', {config: {capacity: 2, chips: 18}}, host);
  assert.equal(created.status, 200);
  const {code} = created.data;
  const hostTicket = await ticket(server, code, host);
  assert.equal(await rejectedWebSocket(server, code, hostTicket, 'https://offline.example'), 403);
  assert.equal(await rejectedWebSocket(server, code, hostTicket, alternateOrigin), 401);
  const first = connect(server, code, hostTicket);
  await roomState(first, state => state.room.members.length === 1);
  assert.equal(await rejectedWebSocket(server, code, hostTicket, origin), 401);
  const second = connect(server, code, await ticket(server, code, visitor, alternateOrigin), alternateOrigin);
  await roomState(first, state => state.room.members.length === 2);
  await roomState(second, state => state.room.members.length === 2);
  assert.equal((await post(server, `/rooms/${code}/ticket`, {}, outsider)).data.code, 'ROOM_FULL');
  assert.equal((await command(second, 'v-start', 'start')).code, 'HOST_ONLY');
  assert.equal((await command(first, 'h-early', 'start')).code, 'NOT_READY');
  assert.equal((await command(first, 'h-ready', 'ready', {ready: true})).type, 'ack');
  await roomState(second, state => state.room.members[0].ready);
  assert.equal((await command(second, 'v-ready', 'ready')).type, 'ack');
  await roomState(first, state => state.room.members.every(member => member.ready));
  assert.equal((await command(first, 'h-start', 'start')).type, 'ack');
  await roomState(second, state => state.game?.phase === 'bet');
  assert.equal((await post(server, `/rooms/${code}/ticket`, {}, outsider)).data.code, 'ROOM_IN_PROGRESS');

  for (const peer of [first, second]) {
    const {game, you} = peer.state;
    assert.equal(game.deck, undefined);
    assert.ok(game.players.find(player => player.id === you).hand.every(card => !card.hidden));
    assert.ok(game.players.find(player => player.id !== you).hand.every(card => card.hidden && !('r' in card) && !('s' in card)));
  }
  const actor = first.state.game.players[first.state.game.turn].id === first.state.you ? first : second;
  const other = actor === first ? second : first;
  const before = actor.state.revision;
  const own = actor.state.game.players.find(player => player.id === actor.state.you);
  assert.equal((await command(other, 'wrong-turn', 'fold')).code, 'NOT_YOUR_TURN');
  assert.equal((await command(actor, 'invalid-card', 'play', {ids: ['invented-card'], extra: 1, allIn: false})).code, 'INVALID_ACTION');
  const play = {id: 'first-wager', revision: before, type: 'play', ids: own.hand.slice(0, 2).map(card => card.id), extra: 1, allIn: false};
  actor.send(play);
  const accepted = await actor.receive(message => message.id === play.id);
  assert.equal(accepted.type, 'ack');
  const afterFirstAck = actor.messageCount;
  actor.send(play);
  const duplicate = await actor.receive(message => message.id === play.id, afterFirstAck);
  assert.deepEqual(duplicate, accepted);
  assert.equal((await command(other, 'stale', 'fold', {revision: before})).code, 'STALE_REVISION');
  assert.equal(actor.state.revision, before + 1);
  assert.equal(actor.state.game.pot, 3);
  const opponentsBoard = other.state.game.players.find(player => player.id === actor.state.you);
  assert.equal(opponentsBoard.field.filter(card => card.hidden).length, 1);
  assert.equal(opponentsBoard.field.filter(card => !card.hidden).length, 1);
  const hostHand = first.state.game.players.find(player => player.id === host.profile.id).hand;

  await server.close();
  server = await startLocalServer({port: 0, dataDirectory});
  const restoredHost = connect(server, code, await ticket(server, code, host));
  await roomState(restoredHost, state => state.room.status === 'playing');
  assert.equal(restoredHost.state.you, host.profile.id);
  assert.equal(restoredHost.state.game.pot, 3);
  assert.deepEqual(restoredHost.state.game.players.find(player => player.id === host.profile.id).hand, hostHand);
  const replaced = closed(restoredHost);
  const newestHost = connect(server, code, await ticket(server, code, host));
  assert.equal(await replaced, 4001);
  await roomState(newestHost, state => state.room.members.find(member => member.id === host.profile.id).connected);
  const restoredVisitor = connect(server, code, await ticket(server, code, visitor));
  await roomState(newestHost, state => state.room.members.every(member => member.connected));
  await roomState(restoredVisitor, state => state.room.members.every(member => member.connected));
  assert.equal((await command(newestHost, 'leave-host', 'leave')).type, 'ack');
  await roomState(restoredVisitor, state => state.room.hostId === visitor.profile.id);
  assert.equal(restoredVisitor.state.room.status, 'playing');
});

test('disconnected active seat times out, transfers over-room host, and permits rematch', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'castle-timeout-'));
  const server = await startLocalServer({port: 0, dataDirectory, disconnectMs: 200});
  t.after(async () => {
    await server.close();
    await rm(dataDirectory, {recursive: true, force: true});
  });
  const sessions = await Promise.all([guest(server, '甲'), guest(server, '乙')]);
  const created = await post(server, '/rooms', {config: {
    capacity: 2, chips: 8, stages: [{from: 1, ante: 8, mult: 1}]
  }}, sessions[0]);
  assert.equal(created.status, 200);
  const {code} = created.data;
  const peers = await Promise.all(sessions.map(async session => connect(server, code, await ticket(server, code, session))));
  const [first, second] = peers;
  await Promise.all(peers.map(peer => roomState(peer, state => state.room.members.length === 2)));
  assert.equal((await command(first, 'ready-first', 'ready')).type, 'ack');
  await roomState(second, state => state.room.members[0].ready);
  assert.equal((await command(second, 'ready-second', 'ready')).type, 'ack');
  await roomState(first, state => state.room.members.every(member => member.ready));
  assert.equal((await command(first, 'start', 'start')).type, 'ack');
  await roomState(second, state => state.game?.phase === 'bet');
  if (second.state.game.players[second.state.game.turn].id === second.state.you) {
    const {hand} = second.state.game.players.find(player => player.id === second.state.you);
    assert.equal((await command(second, 'open', 'play', {ids: [hand[0].id], extra: 0, allIn: true})).type, 'ack');
  }
  await closed(first, 1000);
  await roomState(second, state => state.game?.phase === 'result');
  assert.equal(second.state.game.result.winner, second.state.you);
  assert.equal((await command(second, 'complete', 'ready')).type, 'ack');
  await roomState(second, state => state.room.status === 'over');
  assert.equal(second.state.room.hostId, second.state.you);
  assert.equal(second.state.room.championId, second.state.you);
  assert.equal((await command(second, 'reopen', 'rematch')).type, 'ack');
  assert.equal(second.state.room.status, 'lobby');
  assert.equal((await command(second, 'close-lobby', 'leave')).type, 'ack');
  assert.equal((await post(server, `/rooms/${code}/ticket`, {}, sessions[0])).data.code, 'ROOM_NOT_FOUND');
});

function connectLobby(server, socketOrigin = origin) {
  const socket = new WebSocket(`${server.url.replace(/^http/, 'ws')}/api/lobby/ws`, {origin: socketOrigin});
  const messages = [];
  let latest;
  socket.on('error', () => {});
  socket.on('message', data => {
    const message = JSON.parse(data);
    messages.push(message);
    if (message.type === 'lobby') latest = message.rooms;
  });
  return {
    socket,
    get rooms() { return latest; },
    receiveRooms(predicate) {
      if (latest && predicate(latest)) return Promise.resolve(latest);
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          socket.off('message', check);
          reject(new Error(`Expected lobby state missing; latest=${JSON.stringify(latest)}`));
        }, 4000);
        function check() {
          if (!latest || !predicate(latest)) return;
          clearTimeout(timeout);
          socket.off('message', check);
          resolve(latest);
        }
        socket.on('message', check);
      });
    }
  };
}

test('real-time public lobby streams open rooms accurately without leaking private rooms or PII', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'castle-lobby-'));
  const server = await startLocalServer({port: 0, dataDirectory});
  t.after(async () => {
    await server.close();
    await rm(dataDirectory, {recursive: true, force: true});
  });

  // Origin enforcement on HTTP GET /api/lobby and WS /api/lobby/ws
  assert.equal((await fetch(`${server.url}/api/lobby`, {headers: {Origin: 'https://evil.example'}})).status, 403);
  await new Promise((resolve, reject) => {
    const bad = new WebSocket(`${server.url.replace(/^http/, 'ws')}/api/lobby/ws`, {origin: 'https://evil.example'});
    bad.once('open', () => { bad.close(); reject(new Error('Unexpected lobby WS upgrade')); });
    bad.once('unexpected-response', (_req, res) => { res.resume(); assert.equal(res.statusCode, 403); resolve(); });
    bad.once('error', reject);
  });

  const watcher = connectLobby(server);
  const initial = await watcher.receiveRooms(rooms => Array.isArray(rooms) && rooms.length === 0);
  assert.deepEqual(initial, []);

  const [p1, p2, p3] = await Promise.all([guest(server, '大厅甲'), guest(server, '大厅乙'), guest(server, '大厅丙')]);
  const privRes = await post(server, '/rooms', {config: {capacity: 2, chips: 18, public: false}}, p3);
  assert.equal(privRes.status, 200);
  const privSock = connect(server, privRes.data.code, await ticket(server, privRes.data.code, p3));
  await roomState(privSock, state => state.room.members.length === 1);

  const pubRes = await post(server, '/rooms', {config: {capacity: 3, chips: 50, public: true}}, p1);
  assert.equal(pubRes.status, 200);
  const pubCode = pubRes.data.code;
  // Before host connects, room is not listed
  const httpBefore = await (await fetch(`${server.url}/api/lobby`, {headers: {Origin: origin}})).json();
  assert.deepEqual(httpBefore.rooms, []);

  const s1 = connect(server, pubCode, await ticket(server, pubCode, p1));
  await roomState(s1, state => state.room.members.length === 1);
  const onePlayer = await watcher.receiveRooms(rooms => rooms.some(r => r.code === pubCode && r.players === 1));
  assert.equal(onePlayer.length, 1);
  assert.deepEqual(Object.keys(onePlayer[0]).sort(), ['capacity', 'chips', 'code', 'players']);
  assert.deepEqual(onePlayer[0], {code: pubCode, players: 1, capacity: 3, chips: 50});

  const s2 = connect(server, pubCode, await ticket(server, pubCode, p2));
  await roomState(s2, state => state.room.members.length === 2);
  const twoPlayers = await watcher.receiveRooms(rooms => rooms.some(r => r.code === pubCode && r.players === 2));
  assert.equal(twoPlayers[0].players, 2);

  // Full room (3/3) disappears immediately from public lobby
  const p4 = await guest(server, '大厅丁');
  const s4 = connect(server, pubCode, await ticket(server, pubCode, p4));
  await roomState(s4, state => state.room.members.length === 3);
  await watcher.receiveRooms(rooms => rooms.length === 0);

  // Leaving frees a seat -> room returns with 2/3
  assert.equal((await command(s4, 'leave-p4', 'leave')).type, 'ack');
  const reopened = await watcher.receiveRooms(rooms => rooms.some(r => r.code === pubCode && r.players === 2));
  assert.equal(reopened[0].players, 2);

  // Starting the match removes room from public lobby
  assert.equal((await command(s1, 'r1', 'ready', {ready: true})).type, 'ack');
  await roomState(s2, state => state.room.members.find(m => m.id === p1.profile.id)?.ready);
  assert.equal((await command(s2, 'r2', 'ready', {ready: true})).type, 'ack');
  await roomState(s1, state => state.room.members.every(m => m.ready));
  assert.equal((await command(s1, 'go', 'start')).type, 'ack');
  await watcher.receiveRooms(rooms => rooms.length === 0);

  const httpAfter = await (await fetch(`${server.url}/api/lobby`, {headers: {Origin: origin}})).json();
  assert.deepEqual(httpAfter.rooms, []);

  watcher.socket.close();
  privSock.socket.close();
  s1.socket.close();
  s2.socket.close();
});

test('multiplayer websocket flow supports vanguard claiming, river flip, and blood draft', async t => {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'castle-v9-ws-'));
  const server = await startLocalServer({port: 0, dataDirectory});
  t.after(async () => {
    await server.close();
    await rm(dataDirectory, {recursive: true, force: true});
  });

  const [p1, p2] = await Promise.all([guest(server, '甲'), guest(server, '乙')]);
  const created = await post(server, '/rooms', {config: {
    capacity: 2, chips: 30, vanguard: 1, river: 1, stages: [{from: 1, ante: 1, mult: 1}],
  }}, p1);
  assert.equal(created.status, 200);
  const {code} = created.data;
  const s1 = connect(server, code, await ticket(server, code, p1));
  await roomState(s1, state => state.room.members.length === 1);
  const s2 = connect(server, code, await ticket(server, code, p2));
  await roomState(s1, state => state.room.members.length === 2);

  assert.equal((await command(s1, 'r1', 'ready', {ready: true})).type, 'ack');
  await roomState(s2, state => state.room.members[0].ready);
  assert.equal((await command(s2, 'r2', 'ready', {ready: true})).type, 'ack');
  await roomState(s1, state => state.room.members.every(m => m.ready));
  assert.equal((await command(s1, 'go', 'start')).type, 'ack');

  const st1 = await roomState(s1, state => state.game?.phase === 'bet');
  await roomState(s2, state => state.game?.phase === 'bet');
  assert.equal(st1.game.board.length, 1);
  assert.equal(st1.game.riverRevealed, false);

  const vgId = st1.game.board[0].id;
  const h1 = st1.game.players.find(p => p.id === st1.you).hand;
  assert.equal((await command(s1, 'p1-play', 'play', {
    ids: [h1[0].id], boardIds: [vgId], extra: 1, allIn: false,
  })).type, 'ack');
  const st2 = await roomState(s2, state => state.game?.board?.[0]?.users?.includes(p1.profile.id) && state.game?.players[state.game.turn]?.id === state.you);
  assert.deepEqual(st2.game.board[0].users, [p1.profile.id]);

  const h2 = st2.game.players.find(p => p.id === st2.you).hand;
  assert.equal((await command(s2, 'p2-play', 'play', {
    ids: [h2[0].id], boardIds: [vgId], extra: 1, allIn: false,
  })).type, 'ack');
  const s1Turn2 = s1.messageCount;
  await roomState(s1, state => state.game?.board?.[0]?.users?.includes(p2.profile.id) && state.game?.players[state.game.turn]?.id === state.you);
  assert.equal((await command(s1, 'p1-agree', 'agree')).type, 'ack');
  await roomState(s2, state => state.game?.players.find(p => p.id === p1.profile.id)?.agreed && state.game?.players[state.game.turn]?.id === state.you);
  assert.equal((await command(s2, 'p2-agree', 'agree')).type, 'ack');

  const flipped = await roomState(s1, state => state.game?.riverRevealed === true);
  assert.equal(flipped.game.board.length, 2);
  assert.equal(flipped.game.players.find(p => p.id === p1.profile.id).field.length, 3);
  assert.equal(flipped.game.players[flipped.game.turn].id, flipped.you);
  assert(s1Turn2 >= 0);
  assert.equal((await command(s1, 'p1-draft', 'draft')).type, 'ack');
  const afterDraft = await roomState(s2, state => state.game?.players.find(p => p.id === p1.profile.id)?.drafts === 1);
  const p1SeenByP2 = afterDraft.game.players.find(p => p.id === p1.profile.id);
  assert.equal(p1SeenByP2.draftCost, 2);
  assert(p1SeenByP2.hand.some(c => c.revealedHand && !c.hidden));

  s1.socket.close();
  s2.socket.close();
});
