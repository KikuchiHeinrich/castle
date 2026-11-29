import {createServer} from 'node:http';
import {mkdir, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {Readable} from 'node:stream';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {WebSocketServer} from 'ws';
import {createApi, lobbySocketRoute, socketRoute} from './api.js';
import {Lobby} from './lobby.js';
import {errorResponse, exactOrigins, MAX_MESSAGE_BYTES, randomToken, RequestError, ROOM_CODE} from './protocol.js';
import {Room, roomListing} from './room.js';

const localOrigins = 'http://localhost:8766,http://127.0.0.1:8766,http://localhost:8787,http://127.0.0.1:8787';
const defaultDataDirectory = fileURLToPath(new URL('./.local/', import.meta.url));

async function readStored(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function saveStored(file, value) {
  const temporary = `${file}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), {mode: 0o600, flush: true});
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, {force: true}).catch(() => {});
    throw error;
  }
}

function localLedger(directory) {
  const pending = new Map();
  return (kind, key, operation, value) => {
    const file = join(directory, `${kind}/${key}.json`);
    const previous = pending.get(file) || Promise.resolve();
    const result = previous.catch(() => {}).then(async () => {
      const record = await readStored(file);
      if (kind === 'challenge') {
        if (!(value > Date.now()) || record?.expiresAt > Date.now()) return false;
        await saveStored(file, {expiresAt: value});
        return true;
      }
      if (operation === 'get') return record?.value ?? null;
      if (operation === 'initialize' && record) return record.value;
      if (operation === 'merge') {
        const current = typeof record?.value === 'string'
          ? {nickname: record.value, avatarUrl: null}
          : (record?.value && typeof record.value === 'object' ? record.value : {});
        const merged = {...current, ...value};
        await saveStored(file, {value: merged});
        return merged;
      }
      await saveStored(file, {value});
      return value;
    });
    pending.set(file, result);
    const cleanup = () => { if (pending.get(file) === result) pending.delete(file); };
    result.then(cleanup, cleanup);
    return result;
  };
}

function requestOf(incoming, port, body = true) {
  const options = {method: incoming.method, headers: incoming.headers};
  if (body && !['GET', 'HEAD'].includes(incoming.method)) {
    options.body = Readable.toWeb(incoming);
    options.duplex = 'half';
  }
  return new Request(new URL(incoming.url, `http://localhost:${port}`), options);
}

function localLimiter() {
  const windows = new Map();
  let priorMinute = null;
  return async (address, operation) => {
    const minute = Math.floor(Date.now() / 60_000);
    if (priorMinute !== minute) {
      windows.clear();
      priorMinute = minute;
    }
    const key = `${address || 'unknown'}/${operation}`;
    const count = (windows.get(key) || 0) + 1;
    windows.set(key, count);
    return count <= (operation === 'create' ? 12 : 90);
  };
}

export async function startLocalServer({
  port = 8787, host = '127.0.0.1', dataDirectory = defaultDataDirectory,
  origins = exactOrigins(localOrigins), secret, googleClientId, googleKeys, disconnectMs
} = {}) {
  await Promise.all(['rooms', 'profile', 'challenge'].map(name => mkdir(join(dataDirectory, name), {recursive: true, mode: 0o700})));
  if (!secret) {
    const secretPath = join(dataDirectory, 'local-secret.json');
    secret = (await readStored(secretPath))?.secret;
    if (!secret) {
      secret = randomToken();
      await saveStored(secretPath, {secret});
    }
  }
  const records = new Map();
  const lobbySockets = new Map();
  const timers = new Set();
  const wss = new WebSocketServer({
    noServer: true, clientTracking: false, maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false
  });
  const limit = localLimiter();
  let closing = false;
  let lobbyTimer = null;
  let lobbyState = null;
  const lobby = new Lobby({
    store: {
      load: async () => lobbyState,
      save: async (entries, alarmAt) => {
        lobbyState = entries;
        if (lobbyTimer) {
          clearTimeout(lobbyTimer);
          timers.delete(lobbyTimer);
          lobbyTimer = null;
        }
        if (!alarmAt || closing) return;
        lobbyTimer = setTimeout(() => {
          timers.delete(lobbyTimer);
          lobbyTimer = null;
          lobby.alarm().catch(error => console.error('Local lobby alarm failed', error.message));
        }, Math.max(0, alarmAt - Date.now()));
        lobbyTimer.unref();
        timers.add(lobbyTimer);
      }
    },
    sockets: () => [...lobbySockets.values()].filter(channel => channel.socket.readyState === 1)
  });
  function recordFor(code) {
    if (records.has(code)) return records.get(code);
    const sockets = new Map();
    const file = join(dataDirectory, `rooms/${code}.json`);
    let timer;
    const schedule = at => {
      if (timer) {
        clearTimeout(timer);
        timers.delete(timer);
      }
      if (!at || closing) return;
      timer = setTimeout(() => {
        timers.delete(timer);
        room.alarm().catch(error => {
          console.error('Local room alarm failed', error.message);
          schedule(Date.now() + 1000);
        });
      }, Math.max(0, at - Date.now()));
      timer.unref();
      timers.add(timer);
    };
    const room = new Room({
      store: {
        async load() {
          const saved = await readStored(file);
          schedule(saved?.alarmAt);
          return saved?.room;
        },
        async save(room, alarmAt) {
          if (room) await saveStored(file, {room, alarmAt});
          else await rm(file, {force: true});
          schedule(alarmAt);
        }
      },
      sockets: () => [...sockets.values()].filter(channel => channel.socket.readyState === 1),
      disconnectMs,
      onListing: (roomCode, listing) => lobby.update(roomCode, listing)
    });
    const record = {room, sockets};
    records.set(code, record);
    return record;
  }
  const savedRooms = await readdir(join(dataDirectory, 'rooms'));
  for (const file of savedRooms) {
    const code = file.slice(0, -5);
    if (file.endsWith('.json') && ROOM_CODE.test(code)) {
      const record = recordFor(code);
      await record.room.alarm();
      const loaded = await record.room.refresh();
      await lobby.update(code, roomListing(loaded));
    }
  }
  const api = createApi({
    origins, secret, googleClientId, googleKeys, limit,
    ledger: localLedger(dataDirectory),
    rooms: (code, operation, args) => recordFor(code).room[operation](args),
    lobby: () => lobby.list()
  });
  const server = createServer(async (incoming, outgoing) => {
    let response;
    try {
      const request = requestOf(incoming, port);
      response = await api(request, incoming.socket.remoteAddress);
    } catch (error) {
      response = errorResponse(error);
    }
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(await response.text());
  });
  server.on('upgrade', async (incoming, socket, head) => {
    const ignoreError = () => {};
    socket.on('error', ignoreError);
    let upgraded = false;
    try {
      const request = requestOf(incoming, port, false);
      const pathname = new URL(request.url).pathname;
      if (pathname === '/api/lobby/ws') {
        lobbySocketRoute(request, origins);
        if (!await limit(socket.remoteAddress, 'socket')) throw new RequestError(429, 'RATE_LIMITED', '连接过于频繁，请稍后重试');
        await lobby.connect(meta => new Promise((accept, reject) => {
          const aborted = () => reject(new Error('Upgrade connection closed'));
          socket.once('close', aborted);
          if (socket.destroyed) return aborted();
          wss.handleUpgrade(incoming, socket, head, ws => {
            upgraded = true;
            socket.off('close', aborted);
            socket.off('error', ignoreError);
            const channel = {meta, socket: ws, send: data => ws.send(data), close: (code, reason) => ws.close(code, reason)};
            lobbySockets.set(meta.connectionId, channel);
            ws.on('message', (data, binary) => void lobby.message(channel, binary ? data : data.toString()));
            ws.on('error', () => ws.terminate());
            ws.on('close', () => {
              lobbySockets.delete(meta.connectionId);
              lobby.disconnect(meta.connectionId);
            });
            accept(channel);
          });
        }));
        return;
      }
      const {code, ticket} = socketRoute(request, origins);
      if (!await limit(socket.remoteAddress, 'socket')) throw new RequestError(429, 'RATE_LIMITED', '连接过于频繁，请稍后重试');
      const {room, sockets} = recordFor(code);
      await room.connect({ticket, origin: request.headers.get('Origin')}, meta => new Promise((accept, reject) => {
        const aborted = () => reject(new Error('Upgrade connection closed'));
        socket.once('close', aborted);
        if (socket.destroyed) return aborted();
        wss.handleUpgrade(incoming, socket, head, ws => {
          upgraded = true;
          socket.off('close', aborted);
          socket.off('error', ignoreError);
          const channel = {meta, socket: ws, send: data => ws.send(data), close: (code, reason) => ws.close(code, reason)};
          sockets.set(meta.connectionId, channel);
          ws.on('message', (data, binary) => void room.message(channel, binary ? data : data.toString()));
          ws.on('error', () => ws.terminate());
          ws.on('close', () => {
            sockets.delete(meta.connectionId);
            room.disconnect(meta.connectionId).catch(error => console.error('Local disconnect failed', error.message));
          });
          accept(channel);
        });
      }));
    } catch (error) {
      if (upgraded || socket.destroyed) return;
      const response = errorResponse(error);
      const body = await response.text();
      socket.end(`HTTP/1.1 ${response.status} Request Rejected\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    }
  });
  await new Promise((listening, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      listening();
    });
  });
  return {
    url: `http://${host}:${server.address().port}`,
    async close() {
      closing = true;
      for (const timer of timers) clearTimeout(timer);
      const closingConnections = [];
      for (const {sockets} of records.values()) {
        for (const {socket} of sockets.values()) {
          closingConnections.push(new Promise(resolve => socket.once('close', resolve)));
          socket.terminate();
        }
      }
      for (const {socket} of lobbySockets.values()) {
        closingConnections.push(new Promise(resolve => socket.once('close', resolve)));
        socket.terminate();
      }
      await Promise.all([
        ...closingConnections,
        new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      ]);
      await Promise.all([lobby.pending, ...[...records.values()].map(({room}) => room.pending)]);
      wss.close();
    }
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const {
    ALLOWED_ORIGINS, GOOGLE_CLIENT_ID, SESSION_SECRET, PORT, HOST, CASTLE_DATA_DIRECTORY
  } = process.env;
  const instance = await startLocalServer({
    port: PORT ? Number(PORT) : undefined, host: HOST, dataDirectory: CASTLE_DATA_DIRECTORY,
    origins: ALLOWED_ORIGINS ? exactOrigins(ALLOWED_ORIGINS) : undefined,
    googleClientId: GOOGLE_CLIENT_ID, secret: SESSION_SECRET
  });
  console.log(`Castle multiplayer listening on ${instance.url}`);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => instance.close().then(() => { process.exitCode = 0; }));
  }
}
