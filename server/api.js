import {createAuth} from './auth.js';
import {DEFAULT_STAGES} from './game-source.generated.js';
import {checkOrigin, errorResponse, json, randomRoomCode, readJson, RequestError, ROOM_CODE} from './protocol.js';

function roomConfig(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RequestError(400, 'INVALID_CONFIG', '房间牌局设置有误');
  }
  const {capacity = 4, chips = 30, stages = DEFAULT_STAGES(), vanguard = 1, river = 1} = value;
  const isPublic = value.public === undefined ? true : value.public;
  const ranges = Number.isInteger(capacity) && capacity >= 2 && capacity <= 4
    && Number.isInteger(chips) && chips >= 8 && chips <= 200
    && Number.isInteger(vanguard) && vanguard >= 0 && vanguard <= 2
    && Number.isInteger(river) && river >= 0 && river <= 2
    && typeof isPublic === 'boolean';
  const validStages = Array.isArray(stages) && stages.length >= 1 && stages.length <= 3
    && stages.every((stage, index) => stage && Number.isInteger(stage.from) && stage.from >= 1 && stage.from <= 50
      && (index === 0 ? stage.from === 1 : stage.from > stages[index - 1].from)
      && Number.isInteger(stage.ante) && stage.ante >= 1 && stage.ante <= 10
      && Number.isInteger(stage.mult) && stage.mult >= 1 && stage.mult <= 3);
  if (!ranges || !validStages) throw new RequestError(400, 'INVALID_CONFIG', '房间牌局设置有误');
  return {
    capacity, chips, public: isPublic, vanguard, river,
    stages: stages.map(({from, ante, mult}) => ({from, ante, mult})),
  };
}

export function lobbySocketRoute(request, origins) {
  checkOrigin(request, origins);
  const url = new URL(request.url);
  if (url.pathname !== '/api/lobby/ws') throw new RequestError(404, 'NOT_FOUND', '此地址不存在');
  if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    throw new RequestError(426, 'UPGRADE_REQUIRED', '此地址需要 WebSocket 连接');
  }
}

export function socketRoute(request, origins) {
  checkOrigin(request, origins);
  const url = new URL(request.url);
  const match = /^\/api\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
  const ticket = url.searchParams.get('ticket');
  if (!match || !ROOM_CODE.test(match[1])) throw new RequestError(404, 'ROOM_NOT_FOUND', '房间不存在');
  if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    throw new RequestError(426, 'UPGRADE_REQUIRED', '此地址需要 WebSocket 连接');
  }
  if (!ticket || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) throw new RequestError(401, 'TICKET_INVALID', '房间连接凭证已失效');
  return {code: match[1], ticket};
}

function withCors(response, origin) {
  response.headers.set('Vary', 'Origin');
  if (origin) response.headers.set('Access-Control-Allow-Origin', origin);
  return response;
}

export function createApi({origins, googleClientId, secret, ledger, googleKeys, limit, rooms, lobby}) {
  const auth = createAuth({secret, googleClientId, ledger, googleKeys});
  return async function handle(request, address) {
    let origin;
    try {
      origin = checkOrigin(request, origins);
      if (request.method === 'OPTIONS') {
        return withCors(new Response(null, {status: 204, headers: {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600'
        }}), origin);
      }
      const path = new URL(request.url).pathname;
      if (request.method === 'GET' && path === '/api/config') return withCors(json({googleClientId: googleClientId || null}), origin);
      if (request.method === 'GET' && path === '/api/lobby') {
        if (!await limit(address, 'lobby')) throw new RequestError(429, 'RATE_LIMITED', '请求过于频繁，请稍后重试');
        return withCors(json(lobby ? await lobby() : {rooms: []}), origin);
      }
      if (request.method !== 'POST') throw new RequestError(404, 'NOT_FOUND', '此地址不存在');
      if (!await limit(address, path === '/api/rooms' ? 'create' : 'post')) {
        throw new RequestError(429, 'RATE_LIMITED', '请求过于频繁，请稍后重试');
      }
      let result;
      if (path === '/api/auth/guest') {
        const {nickname, avatarId} = await readJson(request);
        result = await auth.guest(nickname, avatarId);
      } else if (path === '/api/auth/google/challenge') {
        result = await auth.challenge(origin);
      } else if (path === '/api/auth/google') {
        result = await auth.google(await readJson(request), origin);
      } else if (path === '/api/profile') {
        const profile = await auth.authenticated(request);
        const {nickname, avatarId} = await readJson(request);
        result = await auth.update(profile, nickname, avatarId);
      } else if (path === '/api/rooms') {
        const profile = await auth.authenticated(request);
        const {config} = await readJson(request);
        const settings = roomConfig(config);
        for (let attempt = 0; attempt < 6; attempt++) {
          const code = randomRoomCode();
          if (await rooms(code, 'create', {code, profile, config: settings})) {
            result = {code};
            break;
          }
        }
        if (!result) throw new RequestError(503, 'CREATE_FAILED', '暂时无法创建房间，请重试');
      } else {
        const match = /^\/api\/rooms\/([A-Z2-9]+)\/ticket$/.exec(path);
        if (!match || !ROOM_CODE.test(match[1])) throw new RequestError(404, 'ROOM_NOT_FOUND', '房间不存在');
        const profile = await auth.authenticated(request);
        result = await rooms(match[1], 'issueTicket', {profile, origin});
      }
      return withCors(json(result), origin);
    } catch (error) {
      return withCors(errorResponse(error), origin);
    }
  };
}
