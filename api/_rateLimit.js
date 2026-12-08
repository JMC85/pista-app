// api/_rateLimit.js
// Reserva atómica de créditos por IP y protege la cuota global de YouTube.

const crypto = require('crypto');

const FREE_DAILY_LIMIT = 8;
const PREMIUM_DAILY_LIMIT = 20;
const GLOBAL_DAILY_LIMIT = 80;
const TIME_ZONE = 'America/Los_Angeles';

function pacificDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(date);

  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function getPacificDayWindow(now = new Date()) {
  const parts = pacificDateParts(now);
  const dayKey = `${parts.year}-${parts.month}-${parts.day}`;

  const nextDay = new Date(Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day) + 1
  ));
  const nextYear = nextDay.getUTCFullYear();
  // Convertimos la medianoche de Los Ángeles a UTC usando el offset vigente
  // en esa fecha; esto contempla automáticamente los cambios de horario.
  const targetUtcGuess = Date.UTC(nextYear, nextDay.getUTCMonth(), nextDay.getUTCDate());
  const offsetParts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date(targetUtcGuess));

  const offsetValues = Object.fromEntries(offsetParts.map(part => [part.type, part.value]));
  const representedUtc = Date.UTC(
    Number(offsetValues.year),
    Number(offsetValues.month) - 1,
    Number(offsetValues.day),
    Number(offsetValues.hour),
    Number(offsetValues.minute),
    Number(offsetValues.second)
  );
  const offsetMs = representedUtc - targetUtcGuess;
  const resetAt = targetUtcGuess - offsetMs;
  const ttlSeconds = Math.max(60, Math.ceil((resetAt - now.getTime()) / 1000));

  return { dayKey, ttlSeconds, resetAt: new Date(resetAt).toISOString() };
}

const RESERVE_SCRIPT = `
local userCount = tonumber(redis.call('GET', KEYS[1]) or '0')
local globalCount = tonumber(redis.call('GET', KEYS[2]) or '0')
local userLimit = tonumber(ARGV[1])
local globalLimit = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])

if userCount >= userLimit then
  return {0, userCount, globalCount, 1}
end

if globalCount >= globalLimit then
  return {0, userCount, globalCount, 2}
end

userCount = redis.call('INCR', KEYS[1])
globalCount = redis.call('INCR', KEYS[2])
if userCount == 1 then redis.call('EXPIRE', KEYS[1], ttl) end
if globalCount == 1 then redis.call('EXPIRE', KEYS[2], ttl) end

return {1, userCount, globalCount, 0}
`;

async function checkAndIncrement(req) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;

  // Fallar cerrado: sin contador persistente no se permite consumir YouTube.
  if (!url || !token) {
    const error = new Error('El sistema de créditos no está disponible. Probá de nuevo más tarde.');
    error.statusCode = 503;
    throw error;
  }

  const forwardedFor = req.headers['x-forwarded-for'];
  const ip = (forwardedFor || req.socket?.remoteAddress || 'desconocido')
    .split(',')[0]
    .trim();

  // No guardamos la IP en claro en las claves de Redis.
  const ipHash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 32);
  const { dayKey, ttlSeconds, resetAt } = getPacificDayWindow();

  // El código compartido, si existe, queda limitado a 20 créditos; nunca ilimitado.
  const providedCode = req.headers['x-pista-code'];
  const realCode = process.env.PREMIUM_CODE;
  const premium = Boolean(realCode && providedCode && providedCode === realCode);
  const userLimit = premium ? PREMIUM_DAILY_LIMIT : FREE_DAILY_LIMIT;

  const userKey = `pista:credits:${dayKey}:ip:${ipHash}`;
  const globalKey = `pista:credits:${dayKey}:global`;

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify([
        'EVAL',
        RESERVE_SCRIPT,
        2,
        userKey,
        globalKey,
        userLimit,
        GLOBAL_DAILY_LIMIT,
        ttlSeconds
      ])
    });
  } catch (error) {
    const unavailable = new Error('No se pudo verificar el saldo de créditos. Probá de nuevo más tarde.');
    unavailable.statusCode = 503;
    throw unavailable;
  }

  if (!response.ok) {
    const unavailable = new Error('No se pudo verificar el saldo de créditos. Probá de nuevo más tarde.');
    unavailable.statusCode = 503;
    throw unavailable;
  }

  const payload = await response.json();
  if (payload.error || !Array.isArray(payload.result) || payload.result.length < 4) {
    const unavailable = new Error('La respuesta del sistema de créditos no es válida.');
    unavailable.statusCode = 503;
    throw unavailable;
  }

  const [allowedFlag, used, globalUsed, denialCode] = payload.result.map(Number);
  const allowed = allowedFlag === 1;

  return {
    allowed,
    reason: denialCode === 1 ? 'user_limit' : denialCode === 2 ? 'global_limit' : null,
    used,
    limit: userLimit,
    remaining: Math.max(userLimit - used, 0),
    globalUsed,
    globalRemaining: Math.max(GLOBAL_DAILY_LIMIT - globalUsed, 0),
    premium,
    plan: premium ? 'premium' : 'free',
    resetAt
  };
}


const STATUS_SCRIPT = `
local userCount = tonumber(redis.call('GET', KEYS[1]) or '0')
local globalCount = tonumber(redis.call('GET', KEYS[2]) or '0')
return {userCount, globalCount}
`;

async function getCreditStatus(req) {
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;
  if (!url || !token) {
    const error = new Error('El sistema de créditos no está disponible. Probá de nuevo más tarde.');
    error.statusCode = 503;
    throw error;
  }

  const forwardedFor = req.headers['x-forwarded-for'];
  const ip = (forwardedFor || req.socket?.remoteAddress || 'desconocido').split(',')[0].trim();
  const ipHash = crypto.createHash('sha256').update(ip).digest('hex').slice(0, 32);
  const { dayKey, resetAt } = getPacificDayWindow();

  const providedCode = req.headers['x-pista-code'];
  const realCode = process.env.PREMIUM_CODE;
  const premium = Boolean(realCode && providedCode && providedCode === realCode);
  const userLimit = premium ? PREMIUM_DAILY_LIMIT : FREE_DAILY_LIMIT;
  const userKey = `pista:credits:${dayKey}:ip:${ipHash}`;
  const globalKey = `pista:credits:${dayKey}:global`;

  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(['EVAL', STATUS_SCRIPT, 2, userKey, globalKey])
    });
  } catch (error) {
    const unavailable = new Error('No se pudo consultar el saldo de créditos. Probá de nuevo más tarde.');
    unavailable.statusCode = 503;
    throw unavailable;
  }

  if (!response.ok) {
    const unavailable = new Error('No se pudo consultar el saldo de créditos. Probá de nuevo más tarde.');
    unavailable.statusCode = 503;
    throw unavailable;
  }

  const payload = await response.json();
  if (payload.error || !Array.isArray(payload.result) || payload.result.length < 2) {
    const unavailable = new Error('La respuesta del sistema de créditos no es válida.');
    unavailable.statusCode = 503;
    throw unavailable;
  }

  const [used, globalUsed] = payload.result.map(Number);
  if (!Number.isFinite(used) || !Number.isFinite(globalUsed)) {
    const unavailable = new Error('La respuesta del sistema de créditos no es válida.');
    unavailable.statusCode = 503;
    throw unavailable;
  }

  return {
    plan: premium ? 'premium' : 'free',
    used,
    limit: userLimit,
    remaining: Math.max(userLimit - used, 0),
    globalUsed,
    globalRemaining: Math.max(GLOBAL_DAILY_LIMIT - globalUsed, 0),
    premium,
    resetAt
  };
}

module.exports = {
  checkAndIncrement,
  getCreditStatus,
  FREE_DAILY_LIMIT,
  PREMIUM_DAILY_LIMIT,
  GLOBAL_DAILY_LIMIT
};
