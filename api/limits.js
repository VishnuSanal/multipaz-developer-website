// Per-IP rate limit and global daily cap on Gemini calls.
// With Upstash Redis configured (Vercel's Upstash integration sets KV_REST_API_*),
// counters are shared by every instance and the daily window is the UTC day.
// Without it, or if Redis is slow or down, limits fall back to in-memory
// counters, which apply per instance and reset on cold start.
// Lives outside api/ so Vercel doesn't deploy it as its own function.

const { Redis } = require('@upstash/redis');

const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_PER_MIN) || 10;
const DAILY_MAX = Number(process.env.DAILY_REQUEST_LIMIT) || 300;
const REDIS_TIMEOUT_MS = 1500;
// After a Redis failure, use in-memory limits for this long before retrying,
// so an outage doesn't add the timeout to every request.
const REDIS_COOLDOWN_MS = 60_000;

const RATE_LIMITED = { status: 429, error: 'Rate limit exceeded. Please wait a moment.' };
const DAILY_LIMITED = { status: 429, error: 'Daily limit reached. Please try again tomorrow.' };

const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
const redis =
  url && token
    ? new Redis({
        url,
        token,
        retry: { retries: 0 },
        signal: () => AbortSignal.timeout(REDIS_TIMEOUT_MS),
      })
    : null;
let redisDownUntil = 0;

// --- In-memory fallback ---
const rateLimitMap = new Map();
let dailyCount = 0;
let dailyResetTime = Date.now() + 86_400_000;

let memoryCalls = 0;

function rateLimitMemory(ip, namespace) {
  const now = Date.now();
  // Keep IPs around for at most the 60s window: periodically drop entries
  // whose window has expired so they don't linger in memory.
  if (++memoryCalls % 100 === 0) {
    for (const [key, entry] of rateLimitMap) {
      if (now - entry.windowStart > 60_000) rateLimitMap.delete(key);
    }
  }
  const key = namespace ? `${namespace}:${ip}` : ip;
  const entry = rateLimitMap.get(key);
  if (!entry || now - entry.windowStart > 60_000) {
    rateLimitMap.set(key, { windowStart: now, count: 1 });
    return null;
  }
  if (entry.count >= RATE_LIMIT_MAX) return RATE_LIMITED;
  entry.count++;
  return null;
}

function dailyQuotaMemory() {
  const now = Date.now();
  if (now > dailyResetTime) {
    dailyCount = 0;
    dailyResetTime = now + 86_400_000;
  }
  if (dailyCount >= DAILY_MAX) return DAILY_LIMITED;
  dailyCount++;
  return null;
}

// --- Shared (Redis) ---
async function increment(key, ttlSeconds) {
  const [count] = await redis.pipeline().incr(key).expire(key, ttlSeconds).exec();
  return count;
}

async function rateLimitRedis(ip, namespace) {
  const minute = new Date().toISOString().slice(0, 16);
  const prefix = namespace ? `askai:${namespace}:ip` : 'askai:ip';
  const count = await increment(`${prefix}:${ip}:${minute}`, 60);
  return count > RATE_LIMIT_MAX ? RATE_LIMITED : null;
}

async function dailyQuotaRedis() {
  const day = new Date().toISOString().slice(0, 10);
  const count = await increment(`askai:daily:${day}`, 2 * 86_400);
  return count > DAILY_MAX ? DAILY_LIMITED : null;
}

async function withFallback(shared, memory) {
  if (redis && Date.now() >= redisDownUntil) {
    try {
      return await shared();
    } catch (err) {
      redisDownUntil = Date.now() + REDIS_COOLDOWN_MS;
      console.warn(`Shared rate limit unavailable (${err.message}); using in-memory limits for 60s`);
    }
  }
  return memory();
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  return (forwarded ? String(forwarded).split(',')[0].trim() : req.socket && req.socket.remoteAddress) || 'unknown';
}

// Per-IP rate limit; call on every request. Returns null if the request may
// proceed, else { status, error }. An optional namespace gives an endpoint its
// own counter (e.g. 'tts' does not consume the chat quota) while sharing the
// same storage and 60s expiry.
function checkRateLimit(req, namespace) {
  const ip = clientIp(req);
  return withFallback(
    () => rateLimitRedis(ip, namespace),
    () => rateLimitMemory(ip, namespace)
  );
}

// Global daily cap on Gemini calls; call only once a request is valid and about
// to reach Gemini, so bad requests can't use up everyone's quota.
// Returns null if the request may proceed, else { status, error }.
function takeDailyQuota() {
  return withFallback(dailyQuotaRedis, dailyQuotaMemory);
}

module.exports = { checkRateLimit, takeDailyQuota };
