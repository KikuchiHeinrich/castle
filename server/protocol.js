export class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const encoder = new TextEncoder();
export const MAX_MESSAGE_BYTES = 2048;
const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE = /^[A-HJ-NP-Z2-9]{6}$/;

export function randomRoomCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(6)), byte => codeAlphabet[byte % 32]).join('');
}

export function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export async function digest(value) {
  const result = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function normalizeNickname(value) {
  if (typeof value === 'string' && value.length <= 100) {
    const nickname = value.normalize('NFC').trim().replace(/ +/g, ' ');
    const length = Array.from(nickname).length;
    if (length >= 1 && length <= 16 && /^[\p{L}\p{M}\p{N} _-]+$/u.test(nickname) && /[\p{L}\p{N}]/u.test(nickname)) return nickname;
  }
  throw new RequestError(400, 'INVALID_NICKNAME', '昵称需为 1–16 个字符，可用文字、数字、空格、短横线和下划线');
}

export function json(data, status = 200) {
  return Response.json(data, {status, headers: {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}});
}

export function errorResponse(error) {
  if (error instanceof RequestError) return json({code: error.code, message: error.message}, error.status);
  return json({code: 'SERVER_ERROR', message: '服务暂时不可用，请重试'}, 500);
}

export async function readJson(request) {
  const limit = 8192;
  if (!request.body || Number(request.headers.get('Content-Length')) > limit) {
    throw new RequestError(400, 'INVALID_BODY', '请求资料格式有误');
  }
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let length = 0;
  let source = '';
  let value;
  try {
    for (;;) {
      const {value: chunk, done} = await reader.read();
      if (done) break;
      length += chunk.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new Error('body too large');
      }
      source += decoder.decode(chunk, {stream: true});
    }
    value = JSON.parse(source + decoder.decode());
  } catch {
    throw new RequestError(400, 'INVALID_BODY', '请求资料格式有误');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new RequestError(400, 'INVALID_BODY', '请求资料格式有误');
  }
  return value;
}

export function exactOrigins(value) {
  return new Set((value || '').split(',').map(origin => origin.trim()).filter(origin => {
    try {
      const url = new URL(origin);
      return url.origin === origin && ['https:', 'http:'].includes(url.protocol);
    } catch {
      return false;
    }
  }));
}

export function checkOrigin(request, origins) {
  const origin = request.headers.get('Origin');
  if (!origins.has(origin)) throw new RequestError(403, 'ORIGIN_FORBIDDEN', '此网站未获准连接联机服务');
  return origin;
}
