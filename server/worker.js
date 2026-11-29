import {DurableObject} from 'cloudflare:workers';
import {createApi, socketRoute} from './api.js';
import {errorResponse, exactOrigins, RequestError} from './protocol.js';
import {Room} from './room.js';

function peer(socket) {
  const meta = socket.deserializeAttachment();
  return {meta, send: message => socket.send(message), close: (code, reason) => socket.close(code, reason)};
}

export class CastleRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    this.origins = exactOrigins(env.ALLOWED_ORIGINS);
    this.room = new Room({
      store: {
        load: () => ctx.storage.get('room'),
        save: (room, at) => ctx.storage.transaction(async () => {
          if (room) {
            await ctx.storage.put('room', room);
            if ((await ctx.storage.getAlarm()) !== at) await ctx.storage.setAlarm(at);
          } else {
            await ctx.storage.delete('room');
            await ctx.storage.deleteAlarm();
          }
        })
      },
      sockets: () => ctx.getWebSockets().filter(socket => socket.readyState === 1).map(peer)
    });
  }

  async createRoom(args) {
    return this.room.create(args);
  }

  async issueTicket(args) {
    try {
      return {result: await this.room.issueTicket(args)};
    } catch (error) {
      if (error instanceof RequestError) return {error: {status: error.status, code: error.code, message: error.message}};
      throw error;
    }
  }

  async fetch(request) {
    try {
      const {ticket} = socketRoute(request, this.origins);
      const {0: client, 1: server} = new WebSocketPair();
      await this.room.connect({ticket, origin: request.headers.get('Origin')}, meta => {
        this.ctx.acceptWebSocket(server);
        server.serializeAttachment(meta);
        return peer(server);
      });
      return new Response(null, {status: 101, webSocket: client});
    } catch (error) {
      return errorResponse(error);
    }
  }

  webSocketMessage(socket, message) {
    return this.room.message(peer(socket), message);
  }

  webSocketClose(socket, code) {
    if (socket.readyState !== 3) socket.close(code === 1006 || code === 1005 ? 1000 : code);
    return this.room.disconnect(peer(socket).meta.connectionId);
  }

  webSocketError(socket) {
    if (socket.readyState === 1) socket.close(1011, 'Connection error');
    return this.room.disconnect(peer(socket).meta.connectionId);
  }

  alarm() {
    return this.room.alarm();
  }
}

export class CastleIdentity extends DurableObject {
  execute(kind, operation, value) {
    const {ctx} = this;
    return ctx.storage.transaction(async () => {
      const current = await ctx.storage.get('value');
      if (kind === 'challenge' && operation === 'claim') {
        if (current || !(value > Date.now())) return false;
        await ctx.storage.put('value', true);
        await ctx.storage.setAlarm(value);
        return true;
      }
      if (kind === 'profile') {
        if (operation === 'get') return current || null;
        if (operation === 'initialize' && current) return current;
        if (operation === 'merge') {
          const prior = typeof current === 'string'
            ? {nickname: current, avatarUrl: null}
            : (current && typeof current === 'object' ? current : {});
          const merged = {...prior, ...value};
          await ctx.storage.put('value', merged);
          return merged;
        }
        if (operation === 'initialize' || operation === 'put') {
          await ctx.storage.put('value', value);
          return value;
        }
      }
      throw new Error('Invalid identity operation');
    });
  }

  alarm() {
    return this.ctx.storage.deleteAll();
  }
}

export default {
  async fetch(request, env) {
    const origins = exactOrigins(env.ALLOWED_ORIGINS);
    const address = request.headers.get('CF-Connecting-IP') || 'unknown';
    const allow = async (key, operation) => {
      const limiter = operation === 'create' ? env.ROOM_CREATION_LIMIT : env.REQUEST_LIMIT;
      return (await limiter.limit({key: `${operation}/${key}`})).success;
    };
    const getRoom = code => env.ROOMS.get(env.ROOMS.idFromName(code));
    if (new URL(request.url).pathname.endsWith('/ws')) {
      try {
        const {code} = socketRoute(request, origins);
        if (!await allow(address, 'socket')) throw new RequestError(429, 'RATE_LIMITED', '连接过于频繁，请稍后重试');
        return await getRoom(code).fetch(request);
      } catch (error) {
        return errorResponse(error);
      }
    }
    const api = createApi({
      origins,
      secret: env.SESSION_SECRET,
      googleClientId: env.GOOGLE_CLIENT_ID,
      limit: allow,
      rooms: async (code, operation, args) => {
        const room = getRoom(code);
        if (operation === 'create') return room.createRoom(args);
        const reply = await room.issueTicket(args);
        if (reply.error) throw new RequestError(reply.error.status, reply.error.code, reply.error.message);
        return reply.result;
      },
      ledger: (kind, key, operation, value) => {
        const object = env.IDENTITIES.get(env.IDENTITIES.idFromName(`${kind}/${key}`));
        return object.execute(kind, operation, value);
      }
    });
    return api(request, address);
  }
};
