import {RequestError, ROOM_CODE} from './protocol.js';

const MAX_LISTED = 100;
const MAX_SOCKET_BYTES = 512;
const MAX_SOCKET_MESSAGES = 30;

function send(channel, message) {
  try { channel.send(JSON.stringify(message)); } catch {}
}

function close(channel, code, reason) {
  try { channel.close(code, reason); } catch {}
}

function validListing(summary, now) {
  if (!summary || typeof summary !== 'object') return null;
  const {code, players, capacity, chips, expiresAt, updatedAt} = summary;
  if (!ROOM_CODE.test(code || '')) return null;
  if (!Number.isInteger(players) || players < 1) return null;
  if (!Number.isInteger(capacity) || capacity < 2 || capacity > 4 || players >= capacity) return null;
  if (!Number.isInteger(chips) || chips < 8 || chips > 200) return null;
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;
  return {
    code, players, capacity, chips, expiresAt,
    updatedAt: Number.isFinite(updatedAt) ? updatedAt : now
  };
}

export class Lobby {
  constructor({store = null, sockets = () => [], now = Date.now} = {}) {
    this.store = store;
    this.sockets = sockets;
    this.now = now;
    this.pending = Promise.resolve();
    this.entries = null;
    this.rates = new Map();
    this.lastWire = null;
  }

  enqueue(operation) {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  async ensureLoaded() {
    if (this.entries !== null) return;
    const saved = this.store ? await this.store.load() : null;
    const next = new Map();
    const now = this.now();
    if (saved && typeof saved === 'object') {
      for (const [code, summary] of Object.entries(saved)) {
        const clean = validListing({...summary, code}, now);
        if (clean) next.set(code, clean);
      }
    }
    this.entries = next;
    this.lastWire = JSON.stringify(this.wireRooms());
  }

  prune(now = this.now()) {
    let changed = false;
    for (const [code, entry] of this.entries) {
      if (now >= entry.expiresAt || entry.players >= entry.capacity || entry.players < 1) {
        this.entries.delete(code);
        changed = true;
      }
    }
    return changed;
  }

  wireRooms() {
    return [...this.entries.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt || a.code.localeCompare(b.code))
      .slice(0, MAX_LISTED)
      .map(({code, players, capacity, chips}) => ({code, players, capacity, chips}));
  }

  async persist() {
    if (!this.store) return;
    if (!this.entries.size) {
      await this.store.save(null, null);
      return;
    }
    let nextAlarm = Infinity;
    for (const entry of this.entries.values()) {
      if (entry.expiresAt < nextAlarm) nextAlarm = entry.expiresAt;
    }
    await this.store.save(Object.fromEntries(this.entries), Number.isFinite(nextAlarm) ? nextAlarm : null);
  }

  broadcast(rooms = this.wireRooms()) {
    const payload = {type: 'lobby', rooms};
    for (const channel of this.sockets()) send(channel, payload);
  }

  list() {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      const pruned = this.prune();
      const rooms = this.wireRooms();
      const wire = JSON.stringify(rooms);
      if (pruned || wire !== this.lastWire) {
        this.lastWire = wire;
        await this.persist();
      }
      return {rooms};
    });
  }

  update(code, summary) {
    return this.enqueue(async () => {
      if (!ROOM_CODE.test(code || '')) return false;
      await this.ensureLoaded();
      const now = this.now();
      let mutated = this.prune(now);
      const clean = summary ? validListing({...summary, code}, now) : null;
      const had = this.entries.has(code);
      if (clean) {
        const prev = this.entries.get(code);
        if (!prev || prev.players !== clean.players || prev.capacity !== clean.capacity
          || prev.chips !== clean.chips || prev.expiresAt !== clean.expiresAt) {
          this.entries.set(code, clean);
          mutated = true;
        }
        if (this.entries.size > MAX_LISTED) {
          const ordered = [...this.entries.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.code.localeCompare(b.code));
          this.entries = new Map(ordered.slice(0, MAX_LISTED).map(entry => [entry.code, entry]));
          mutated = true;
        }
      } else if (had) {
        this.entries.delete(code);
        mutated = true;
      }
      if (!mutated) return false;
      const rooms = this.wireRooms();
      const wire = JSON.stringify(rooms);
      const changed = wire !== this.lastWire;
      this.lastWire = wire;
      await this.persist();
      if (changed) this.broadcast(rooms);
      return true;
    });
  }

  connect(accept) {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      const now = this.now();
      if (this.prune(now)) {
        this.lastWire = JSON.stringify(this.wireRooms());
        await this.persist();
      }
      const connectionId = crypto.randomUUID();
      const channel = await accept({connectionId});
      send(channel, {type: 'lobby', rooms: this.wireRooms()});
      return channel;
    });
  }

  message(channel, data) {
    const connectionId = channel.meta?.connectionId;
    const window = Math.floor(this.now() / 10_000);
    const rate = this.rates.get(connectionId);
    const count = rate?.window === window ? rate.count + 1 : 1;
    if (connectionId) this.rates.set(connectionId, {window, count});
    if (count > MAX_SOCKET_MESSAGES) {
      if (count === MAX_SOCKET_MESSAGES + 1) {
        send(channel, {type: 'error', code: 'RATE_LIMITED', message: '操作过于频繁，请重新连接'});
        close(channel, 1008, 'Rate limit');
      }
      return Promise.resolve();
    }
    if (typeof data !== 'string' || data.length > MAX_SOCKET_BYTES) {
      close(channel, 1009, 'Invalid message size');
      return Promise.resolve();
    }
    try {
      const msg = JSON.parse(data);
      if (msg?.type === 'ping') send(channel, {type: 'pong'});
    } catch {}
    return Promise.resolve();
  }

  disconnect(connectionId) {
    if (connectionId) this.rates.delete(connectionId);
    return Promise.resolve();
  }

  alarm() {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (!this.prune()) return;
      const rooms = this.wireRooms();
      const wire = JSON.stringify(rooms);
      const changed = wire !== this.lastWire;
      this.lastWire = wire;
      await this.persist();
      if (changed) this.broadcast(rooms);
    });
  }
}

export {RequestError};
