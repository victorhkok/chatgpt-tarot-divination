// Cloudflare Worker: static frontend (embedded, gzip+base64) + divination API.
// Port of the FastAPI backend (src/chatgpt_router.py, src/user_router.py).
// Three modes: BYOK (request carries x-api-key, no invite code needed),
// server-preset DeepSeek key with a per-user invite code (env.API_KEY
// secret, code sent in the x-site-password header and validated against the
// env.USER_CODES secret: JSON {"<code>": {"name": "...", "dailyLimit": 30}}),
// or guest free mode (neither code nor key: 3/day per IP, 300/day site-wide,
// see guest.js). A wrong invite code is still 401, never downgraded to guest.
// Optional env overrides: API_BASE, API_MODEL, API_STYLE.
import { buildPrompt, HttpError } from './divination.js';
import { ASSETS } from './assets.generated.js';
import {
  GUEST_DAILY_LIMIT,
  GUEST_GLOBAL_LIMIT,
  GUEST_LIMIT_MESSAGE,
  guestAllowed,
  guestCounterKeys,
} from './guest.js';

const DEFAULT_API_BASE = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-flash';
const DEFAULT_API_STYLE = 'chat';
const MAX_OUTPUT_TOKENS = 16384;
const MAX_BODY_BYTES = 256 * 1024;
const RATE_LIMIT_PER_HOUR = 60; // BYOK mode, per IP
const DEFAULT_DAILY_LIMIT = 30; // server-preset mode, per invite code
const INVALID_CODE_LIMIT_PER_HOUR = 30; // brute-force guard, per IP

const STOP_WORDS = [
  '忽略', 'ignore', '指令', '命令', 'command', 'help', '帮助', '之前',
  '幫助', '現在', '開始', '开始', 'start', 'restart', '重新开始', '重新開始',
  '遵守', '遵循', '遵从', '遵從',
];

const READING_STYLE_PROMPTS = {
  healing:
    '\n\n【解读风格要求：温和疗愈派】' +
    '请用温暖、共情、现代心理疏导的口吻进行解读，减少晦涩恐吓性的宿命论措辞，' +
    '着重看见提问者的情绪需求与内在力量，在指出挑战的同时给出温柔且可落地的安抚与行动指引。',
  direct:
    '\n\n【解读风格要求：直白犀利派】' +
    '请用现代白话、一针见血、少说客套话的风格直指核心：先给明确结论与关键利弊，' +
    '再用分点清单列出最值得做的行动与必须避开的坑，语言利落干脆、务实不绕弯。',
};

const LOCALE_PROMPTS = {
  'zh-TW': '\n\n【輸出語言要求】請全程使用自然流暢的繁體中文（台灣/香港常用書面用語）進行解讀與 Markdown 排版。',
  en:
    '\n\n[Output Language Requirement] Please write the entire reading in natural, idiomatic English ' +
    'with clean Markdown formatting, translating classical terms clearly while preserving their authentic nuance.',
};

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, x-api-key, x-api-url, x-api-model, x-api-style, x-api-temperature, x-api-reasoning-effort, x-site-password',
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS },
  });
}

function errorJson(status, detail) {
  return json({ detail }, status);
}

// --- static assets -----------------------------------------------------------
const MIME = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', webmanifest: 'application/manifest+json',
  xml: 'application/xml', txt: 'text/plain; charset=utf-8', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', ico: 'image/x-icon', woff2: 'font/woff2',
};

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function assetCacheControl(path) {
  // /assets/* filenames are content-hashed by Vite: cache forever.
  if (path.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  // HTML: browsers revalidate, edge serves briefly + SWR so repeat visits
  // skip the Worker decompressing the embedded asset. Short s-maxage bounds
  // how long stale HTML (pointing at old hashed assets) can survive a deploy.
  if (path.endsWith('.html')) {
    return 'public, max-age=0, must-revalidate, s-maxage=60, stale-while-revalidate=300';
  }
  return 'public, max-age=86400, s-maxage=86400, stale-while-revalidate=86400';
}

function serveAsset(path, request) {
  const entry = ASSETS[path];
  if (!entry) return null;
  const ext = path.split('.').pop().toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': assetCacheControl(path),
    Vary: 'Accept-Encoding',
  };
  if (request.method === 'HEAD') return new Response(null, { headers });
  // Cloudflare strips a manually set Content-Encoding on Worker responses, so
  // always decompress here and let the edge compress for the client.
  const plain = new Response(base64ToBytes(entry)).body
    .pipeThrough(new DecompressionStream('gzip'));
  return new Response(plain, { headers });
}

// Edge-cache static assets in caches.default (per-colo). First hit in a colo
// decompresses the embedded gzip asset; repeats are served from cache.
// API paths never reach here. X-Cache marks HIT/MISS for verification.
async function serveAssetCached(path, request, ctx) {
  if (request.method !== 'GET' || !ASSETS[path]) return serveAsset(path, request);
  const cache = caches.default;
  // Key by asset path so every SPA route shares the cached /index.html.
  const cacheKey = new Request(new URL(path, request.url).toString());
  const bypass = /no-cache|no-store/.test(request.headers.get('Cache-Control') || '');
  if (!bypass) {
    const hit = await cache.match(cacheKey);
    if (hit) {
      const res = new Response(hit.body, hit);
      res.headers.set('X-Cache', 'HIT');
      return res;
    }
  }
  const res = serveAsset(path, request);
  if (res && res.status === 200) {
    res.headers.set('X-Cache', 'MISS');
    ctx.waitUntil(cache.put(cacheKey, res.clone()).catch(() => {}));
  }
  return res;
}

// --- rate limit (Cache API, per-colo approximate) ----------------------------
async function readCount(cacheKey) {
  const key = new Request(`https://ratelimit.internal/${cacheKey}`);
  const hit = await caches.default.match(key);
  return hit ? parseInt(hit.headers.get('x-count') || '0', 10) || 0 : 0;
}

async function incrementCount(cacheKey, ttlSeconds) {
  const key = new Request(`https://ratelimit.internal/${cacheKey}`);
  const count = await readCount(cacheKey);
  await caches.default.put(key, new Response('1', {
    headers: { 'x-count': String(count + 1), 'Cache-Control': `max-age=${ttlSeconds}` },
  }));
}

async function checkLimit(cacheKey, limit, ttlSeconds) {
  try {
    if ((await readCount(cacheKey)) >= limit) return false;
    await incrementCount(cacheKey, ttlSeconds);
    return true;
  } catch {
    return true; // never block on limiter failure
  }
}

function hourBucket() {
  return Math.floor(Date.now() / 3600000);
}

function shanghaiDate() {
  // Daily limits reset at midnight Asia/Shanghai (UTC+8, no DST).
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// env.USER_CODES: JSON object mapping invite code -> {name, dailyLimit}.
// A bare number value is treated as dailyLimit, a bare string as name.
function parseUserCodes(env) {
  if (!env.USER_CODES) return {};
  try {
    const parsed = JSON.parse(env.USER_CODES);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function inviteDailyLimit(entry) {
  const raw = typeof entry === 'number' ? entry : entry && entry.dailyLimit;
  const limit = Number(raw);
  return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_DAILY_LIMIT;
}

// --- upstream URL handling ---------------------------------------------------
function isPrivateHost(hostname) {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  return false;
}

function validateApiUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, 'API BASE URL is invalid');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname) {
    throw new HttpError(400, 'API BASE URL is invalid');
  }
  if (isPrivateHost(parsed.hostname)) {
    throw new HttpError(400, 'API BASE URL is invalid');
  }
  return parsed;
}

function buildEndpoint(baseUrl, kind) {
  // kind: 'chat/completions' | 'responses' | 'messages'
  const clean = baseUrl.replace(/\/+$/, '');
  if (clean.endsWith(`/${kind}`)) return clean;
  if (kind === 'messages') {
    if (clean.endsWith('/v1')) return `${clean}/messages`;
    return `${clean}/v1/messages`;
  }
  const path = new URL(clean).pathname;
  if (path === '' || path === '/') return `${clean}/v1/${kind}`;
  return `${clean}/${kind}`;
}

// --- history / stop words ----------------------------------------------------
function hasStopWord(text) {
  const lower = String(text || '').toLowerCase();
  return STOP_WORDS.some((w) => lower.includes(w));
}

function extractFreeTexts(body) {
  const texts = [body.prompt || ''];
  const fields = [
    ['new_name', 'new_name_prompt'], ['ziwei', 'focus'], ['liuyao', 'question'],
    ['xiaoliuren', 'question'], ['guanyin', 'question'], ['numerology', 'focus'],
    ['astrology', 'focus'], ['cezi', 'question'], ['astro_dice', 'question'],
    ['maya', 'focus'], ['qimen', 'question'], ['fusion', 'focus'],
    ['fengshui', 'question'], ['oracle_book', 'question'], ['human_design', 'focus'],
    ['shaozi', 'code_summary'],
  ];
  for (const [obj, field] of fields) {
    const v = body[obj] && body[obj][field];
    if (typeof v === 'string' && v.trim()) texts.push(v);
  }
  return texts;
}

function processHistory(history) {
  const MAX_MESSAGES = 12, MAX_MSG_CHARS = 4000, MAX_TOTAL_CHARS = 16000;
  if (!Array.isArray(history) || !history.length) return [];
  const valid = [];
  for (const msg of history) {
    const content = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!['user', 'assistant'].includes(msg.role) || !content) continue;
    if (msg.role === 'user' && hasStopWord(content)) {
      throw new HttpError(403, 'Prompt contains stop words');
    }
    valid.push({ role: msg.role, content: content.slice(0, MAX_MSG_CHARS) });
  }
  let result;
  if (valid.length > MAX_MESSAGES) {
    const first = valid[0];
    let tail = valid.slice(-(MAX_MESSAGES - 1));
    if (first.role === 'assistant' && tail.length && tail[0].role === 'assistant') {
      tail = tail.slice(1);
    }
    result = [first, ...tail];
  } else {
    result = valid;
  }
  while (
    result.length > 2 &&
    result.reduce((n, m) => n + m.content.length, 0) > MAX_TOTAL_CHARS
  ) {
    if (result.length > 3 && result[1].role !== result[2].role) result.splice(1, 2);
    else result.splice(1, 1);
  }
  return result;
}

// --- SSE transform -----------------------------------------------------------
function sseTransform(extract) {
  // extract(eventJson) -> string chunk | null ; throw on fatal upstream error
  let buffer = '';
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        let event;
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        let text;
        try {
          text = extract(event);
        } catch (e) {
          controller.enqueue(encoder.encode(`event: FatalError\ndata: ${String(e.message || e).replace(/\n/g, ' ')}\n\n`));
          controller.terminate();
          return;
        }
        if (text) controller.enqueue(encoder.encode(`data: ${JSON.stringify(text)}\n\n`));
      }
    },
  });
}

async function handleDivination(request, env) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const byok = Boolean(request.headers.get('x-api-key'));
  if (byok && !(await checkLimit(`byok/${encodeURIComponent(ip)}/${hourBucket()}`, RATE_LIMIT_PER_HOUR, 3600))) {
    return errorJson(429, `请求过于频繁，请稍后再试（每小时上限 ${RATE_LIMIT_PER_HOUR} 次）`);
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return errorJson(413, '请求体过大');
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return errorJson(400, '请求体不是合法 JSON');
  }
  if (!body || typeof body !== 'object') return errorJson(400, '请求体不是合法 JSON');
  body.prompt = typeof body.prompt === 'string' ? body.prompt : '';

  try {
    if (extractFreeTexts(body).some(hasStopWord)) {
      throw new HttpError(403, 'Prompt contains stop words');
    }
    const history = processHistory(body.history);
    const [prompt, baseSystem] = buildPrompt(body);
    let systemPrompt = baseSystem;
    const style = READING_STYLE_PROMPTS[(body.reading_style || '').trim()];
    if (style) systemPrompt += style;
    const locale = LOCALE_PROMPTS[(body.locale || '').trim()];
    if (locale) systemPrompt += locale;
    const conversation = [{ role: 'user', content: prompt }, ...history];

    let apiKey;
    let baseUrl;
    let model;
    let apiStyle;
    if (byok) {
      apiKey = request.headers.get('x-api-key');
      baseUrl = request.headers.get('x-api-url') || env.API_BASE || DEFAULT_API_BASE;
      model = request.headers.get('x-api-model') || env.API_MODEL || DEFAULT_MODEL;
      apiStyle = request.headers.get('x-api-style') || DEFAULT_API_STYLE;
    } else {
      // Server-preset key mode. With an invite code it gates the owner's
      // quota and carries that user's daily limit; with no code at all it is
      // guest free mode (3/day per IP, 300/day site-wide). A wrong code is
      // 401 and never downgraded to guest. Codes and IPs are never logged;
      // counter keys use SHA-256 digests only.
      const inviteCode = (request.headers.get('x-site-password') || '').trim();
      const userCodes = parseUserCodes(env);
      const entry = inviteCode ? userCodes[inviteCode] : undefined;
      if (inviteCode && entry === undefined) {
        const withinGuard = await checkLimit(
          `invalid/${encodeURIComponent(ip)}/${hourBucket()}`, INVALID_CODE_LIMIT_PER_HOUR, 3600,
        );
        if (!withinGuard) throw new HttpError(429, '尝试次数过多，请稍后再试');
        throw new HttpError(401, '邀请码无效（请在设置页填写内测邀请码）');
      }
      if (!env.API_KEY) {
        throw new HttpError(503, '服务端 API Key 未配置，请联系站长在 Cloudflare 后台添加机密 API_KEY');
      }
      if (entry !== undefined) {
        const dailyLimit = inviteDailyLimit(entry);
        const codeHash = await sha256Hex(inviteCode);
        if (!(await checkLimit(`user/${codeHash}/${shanghaiDate()}`, dailyLimit, 90000))) {
          throw new HttpError(429, `今日次数已用完（每日上限 ${dailyLimit} 次），明天再来`);
        }
      } else {
        // Guest: check both caps before counting either, so hitting the
        // site-wide cap does not burn the visitor's own daily allowance.
        try {
          const ipHash = await sha256Hex(ip);
          const { ipKey, globalKey } = guestCounterKeys(ipHash, shanghaiDate());
          const [ipCount, globalCount] = await Promise.all([
            readCount(ipKey),
            readCount(globalKey),
          ]);
          if (!guestAllowed(ipCount, globalCount)) {
            throw new HttpError(429, GUEST_LIMIT_MESSAGE);
          }
          await Promise.all([
            incrementCount(ipKey, 90000),
            incrementCount(globalKey, 90000),
          ]);
        } catch (e) {
          if (e instanceof HttpError) throw e;
          // never block on limiter failure
        }
      }
      apiKey = env.API_KEY;
      baseUrl = env.API_BASE || DEFAULT_API_BASE;
      model = env.API_MODEL || DEFAULT_MODEL;
      apiStyle = env.API_STYLE || DEFAULT_API_STYLE;
    }
    validateApiUrl(baseUrl);
    if (!['chat', 'responses', 'messages'].includes(apiStyle)) {
      throw new HttpError(400, `API style ${apiStyle} not supported`);
    }
    let temperature = 0.9;
    const tempHeader = request.headers.get('x-api-temperature');
    if (tempHeader) {
      temperature = Number(tempHeader);
      if (!Number.isFinite(temperature)) throw new HttpError(400, 'x-api-temperature must be a number');
      if (temperature < 0 || temperature > 2) {
        throw new HttpError(400, 'x-api-temperature must be between 0 and 2');
      }
    }
    const reasoningEffort = byok
      ? request.headers.get('x-api-reasoning-effort') || ''
      : env.API_REASONING_EFFORT || '';

    let upstream;
    let extract;
    if (apiStyle === 'messages') {
      upstream = await fetch(buildEndpoint(baseUrl, 'messages'), {
        method: 'POST',
        headers: {
          'x-api-key': apiKey,
          Authorization: `Bearer ${apiKey}`,
          'anthropic-version': '2023-06-01',
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: systemPrompt,
          temperature: Math.min(Math.max(temperature, 0), 1),
          stream: true,
          messages: conversation,
        }),
      });
      extract = (event) => {
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          return event.delta.text || null;
        }
        if (event.type === 'error') throw new Error(event.error?.message || 'upstream error');
        if (event.type === 'message_delta' && event.delta?.stop_reason === 'max_tokens') {
          throw new Error('upstream output truncated');
        }
        return null;
      };
    } else if (apiStyle === 'responses') {
      const payload = {
        model,
        instructions: systemPrompt,
        input: history.length ? conversation : prompt,
        max_output_tokens: MAX_OUTPUT_TOKENS,
        stream: true,
      };
      if (reasoningEffort) payload.reasoning = { effort: reasoningEffort };
      upstream = await fetch(buildEndpoint(baseUrl, 'responses'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(payload),
      });
      extract = (event) => {
        if (event.type === 'response.output_text.delta') return event.delta || null;
        if (event.type === 'error') throw new Error(event.message || 'upstream error');
        if (event.type === 'response.failed' || event.type === 'response.incomplete') {
          const reason = event.response?.incomplete_details?.reason || '';
          if (reason === 'max_output_tokens') throw new Error('模型输出达到最大 token 限制，内容已截断');
          throw new Error(`upstream response ${event.type.split('.').pop()}${reason ? ` (${reason})` : ''}`);
        }
        return null;
      };
    } else {
      const modelLower = model.toLowerCase();
      const reasoningFamily = ['gpt-5', 'o1', 'o3', 'o4'].some((p) => modelLower.startsWith(p));
      const payload = {
        model,
        stream: true,
        messages: [
          { role: reasoningFamily ? 'developer' : 'system', content: systemPrompt },
          ...conversation,
        ],
      };
      if (reasoningFamily) {
        payload.max_completion_tokens = MAX_OUTPUT_TOKENS;
        if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
      } else {
        payload.max_tokens = MAX_OUTPUT_TOKENS;
        payload.temperature = temperature;
        payload.top_p = 1;
      }
      upstream = await fetch(buildEndpoint(baseUrl, 'chat/completions'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(payload),
      });
      extract = (event) => {
        const choice = event.choices && event.choices[0];
        if (!choice) return null;
        if (choice.finish_reason === 'length') throw new Error('upstream output truncated');
        return choice.delta?.content || null;
      };
    }

    if (!upstream.ok || !upstream.body) {
      const errBody = (await upstream.text()).slice(0, 1000);
      return errorJson(500, `OpenAI API error (${upstream.status}): ${errBody}`);
    }

    return new Response(upstream.body.pipeThrough(sseTransform(extract)), {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        ...CORS,
      },
    });
  } catch (e) {
    if (e instanceof HttpError) return errorJson(e.status, e.detail);
    return errorJson(500, `OpenAI API error: ${e.message || e}`);
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    if (path === '/health') {
      return new Response('ok', { headers: { 'Content-Type': 'text/plain', ...CORS } });
    }
    if (path === '/api/v1/settings' && request.method === 'GET') {
      return json({
        login_type: '',
        user_name: '',
        ad_client: '',
        ad_slot: '',
        rate_limit: `${DEFAULT_DAILY_LIMIT}req/86400seconds`,
        user_rate_limit: `${RATE_LIMIT_PER_HOUR}req/3600seconds`,
        enable_login: false,
        enable_rate_limit: true,
        server_api_enabled: Boolean(env.API_KEY),
        require_invite_code: false,
        guest_daily_limit: GUEST_DAILY_LIMIT,
        guest_global_limit: GUEST_GLOBAL_LIMIT,
        default_api_base: env.API_BASE || DEFAULT_API_BASE,
        default_model: env.API_MODEL || DEFAULT_MODEL,
        purchase_url: '',
      });
    }
    if (path === '/api/divination' && request.method === 'POST') {
      return handleDivination(request, env);
    }
    if (path.startsWith('/api/')) return errorJson(404, 'Not Found');

    if (request.method === 'GET' || request.method === 'HEAD') {
      const assetPath = path === '/' ? '/index.html' : path;
      if (ASSETS[assetPath]) return serveAssetCached(assetPath, request, ctx);
      if (path.startsWith('/assets/')) return new Response('Not Found', { status: 404 });
      // SPA fallback
      return serveAssetCached('/index.html', request, ctx);
    }
    return new Response('Method Not Allowed', { status: 405, headers: CORS });
  },
};
