'use strict';
/* Azure 语音（文本转语音）服务端代理 —— 只用 Node 自带模块
 *
 * 为什么放在服务端：
 *  1. Azure 的密钥绝不能写进网页，否则任何人查看源代码就能拿去刷额度；
 *  2. 浏览器只需要播放服务端合成好的 mp3，不再依赖各浏览器自带的
 *     speechSynthesis，Chrome / Safari / 平板 / 老设备听到的声音一致；
 *  3. 同一句话缓存起来，考试模式「听两遍」和反复点读都不重复计费。
 *
 * 兼容性说明（重要）：
 *  不同 Azure 资源（单服务语音资源 / 多服务资源 / 自定义子域 / 世纪互联）
 *  能接受的区域端点、自定义域路径、SSML 写法并不完全一致。所以第一次合成时会
 *  依次试探几种「端点 + SSML 写法」的组合，把第一个返回 200 的组合记下来，
 *  后续请求直接用它。这样填错终结点、或 Azure 不接受某种 prosody 写法时，
 *  不需要改配置就能正常工作。诊断信息（不含密钥）见 /api/config 的 tts 字段。
 *
 * 配置项（环境变量，见 docker-compose.yml / README.md）：
 *  AZURE_TTS_KEY       语音资源的密钥（留空 = 不启用，自动退回浏览器朗读）
 *  AZURE_TTS_REGION    区域，默认 eastus（也可用 eastasia / japaneast 等）
 *  AZURE_TTS_RESOURCE  可选：资源的自定义子域名（多服务资源 / 自定义域时填）
 *  AZURE_TTS_ENDPOINT  可选：合成地址，填了会优先尝试；门户给的「终结点」也能用
 *  AZURE_TTS_VOICE     可选：默认语音 short name
 *  AZURE_TTS_FORMAT    可选：输出格式，默认 audio-24khz-48kbitrate-mono-mp3
 *
 * 参考：https://learn.microsoft.com/azure/ai-services/speech-service/rest-text-to-speech
 */
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const KEY = (process.env.AZURE_TTS_KEY || '').trim();
const REGION = (process.env.AZURE_TTS_REGION || 'eastus').trim();
const FORMAT = (process.env.AZURE_TTS_FORMAT || 'audio-24khz-48kbitrate-mono-mp3').trim();
const RAW_ENDPOINT = (process.env.AZURE_TTS_ENDPOINT || '').trim();
/* 允许把门户里的完整终结点直接填进来，自动提取子域名 */
const RESOURCE = (process.env.AZURE_TTS_RESOURCE || '').trim()
  .replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
  .replace(/\.(cognitiveservices\.azure\.com|api\.cognitive\.microsoft\.com)$/i, '');

const TTS_PATH = '/cognitiveservices/v1';
const TIMEOUT = 12000;             // 单次合成超时
const MAX_TEXT = 500;              // 一句话的最长字符数
const MAX_AUDIO = 8 * 1024 * 1024; // 单个音频上限
const MAX_CACHE = 400;             // 缓存条数
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const RATE_MIN = 0.5, RATE_MAX = 2;
const LIMIT_WINDOW = 60 * 1000, LIMIT_COUNT = 120; // 每个 IP 每分钟真实合成次数
const PROBE_COOLDOWN = 60 * 1000;   // 全部组合都失败后的重试冷却

/* 可选的朗读声音：pair 是对话模式里另一个人的声音（一问一答） */
const VOICES = [
  { id: 'en-GB-LibbyNeural', name: '英式 · 女声 Libby', pair: 'en-GB-RyanNeural' },
  { id: 'en-GB-RyanNeural', name: '英式 · 男声 Ryan', pair: 'en-GB-LibbyNeural' },
  { id: 'en-GB-SoniaNeural', name: '英式 · 女声 Sonia', pair: 'en-GB-RyanNeural' },
  { id: 'en-US-JennyNeural', name: '美式 · 女声 Jenny', pair: 'en-US-GuyNeural' },
  { id: 'en-US-GuyNeural', name: '美式 · 男声 Guy', pair: 'en-US-JennyNeural' },
  { id: 'en-US-AvaNeural', name: '美式 · 女声 Ava', pair: 'en-US-GuyNeural' }
];
const VOICE_IDS = new Set(VOICES.map(v => v.id).concat(VOICES.map(v => v.pair)));
const VOICE_RE = /^[a-z]{2}-[A-Z]{2}-[A-Za-z0-9:_-]{1,64}$/;
const DEFAULT_VOICE = (VOICE_IDS.has((process.env.AZURE_TTS_VOICE || '').trim())
  ? (process.env.AZURE_TTS_VOICE || '').trim() : VOICES[0].id);

/* ---------- 端点候选 ---------- */
function normalizeEndpoint(u) {
  if (!u) return '';
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' && x.protocol !== 'http:') return '';
    // 门户「密钥和终结点」给的多半是根路径，或 /tts/、/sts/… 之类 → 统一到合成路径
    if (!x.pathname || x.pathname === '/' || /^\/(tts|sts|api)\/?$/i.test(x.pathname))
      x.pathname = TTS_PATH;
    // api.cognitive.microsoft.com 是令牌/管理域，不是合成域
    if (/\.api\.cognitive\.microsoft\.com$/i.test(x.hostname))
      x.hostname = x.hostname.replace(/\.api\.cognitive\.microsoft\.com$/i, '.tts.speech.microsoft.com');
    x.search = ''; x.hash = '';
    return x.toString();
  } catch (e) { return ''; }
}
function endpointCandidates() {
  const list = [];
  const add = u => { u = normalizeEndpoint(u); if (u && !list.includes(u)) list.push(u); };
  add(RAW_ENDPOINT);
  if (RESOURCE) {
    add(`https://${RESOURCE}.cognitiveservices.azure.com${TTS_PATH}`);
    add(`https://${RESOURCE}.cognitiveservices.azure.com/tts${TTS_PATH}`);
  }
  add(`https://${REGION}.tts.speech.microsoft.com${TTS_PATH}`);
  if (!list.length) add(`https://eastus.tts.speech.microsoft.com${TTS_PATH}`);
  return list;
}
const CANDIDATES = endpointCandidates();

const fail = (status, msg) => Object.assign(new Error(msg), { status });

function cleanText(v) {
  return String(v == null ? '' : v)
    // XML 1.0 不允许的控制字符会直接让 Azure 返回 400
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .trim().slice(0, MAX_TEXT);
}
function xmlEsc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
/* 语音名和语速都做严格校验，避免 SSML 注入 */
function safeVoice(v) {
  const s = String(v || '').trim();
  return VOICE_RE.test(s) ? s : DEFAULT_VOICE;
}
function safeRate(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(RATE_MAX, Math.max(RATE_MIN, n)) : 1;
}
/* style: none=不带 prosody；number=rate="0.85"；percent=rate="-15%" */
function ssml(voice, rate, text, style) {
  const lang = voice.slice(0, 5); // en-GB / en-US
  let inner = xmlEsc(text);
  if (style === 'number') inner = `<prosody rate="${rate}">${inner}</prosody>`;
  else if (style === 'percent') {
    const pct = Math.round((rate - 1) * 100);
    inner = `<prosody rate="${pct > 0 ? '+' : ''}${pct}%">${inner}</prosody>`;
  }
  const head = style === 'none'
    ? `<speak version="1.0" xml:lang="${lang}">`
    : `<speak version="1.0" xmlns="http://www.w3.org/2001/10/Synthesis" xml:lang="${lang}">`;
  return head + `<voice name="${voice}">${inner}</voice></speak>`;
}

/* ---------- 内存缓存（LRU）+ 并发合并 ---------- */
const cache = new Map();       // key -> Buffer
const pending = new Map();     // key -> Promise<Buffer>
let cacheBytes = 0;
const keyOf = (voice, rate, text) =>
  crypto.createHash('sha1').update(voice + '|' + rate + '|' + text).digest('hex');
function cacheGet(k) {
  const b = cache.get(k);
  if (!b) return null;
  cache.delete(k); cache.set(k, b); // 移到末尾，最近使用
  return b;
}
function cachePut(k, buf) {
  if (buf.length > MAX_AUDIO) return;
  cache.set(k, buf); cacheBytes += buf.length;
  while (cache.size > MAX_CACHE || cacheBytes > MAX_CACHE_BYTES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cacheBytes -= cache.get(oldest).length;
    cache.delete(oldest);
  }
}
const hits = new Map();        // ip -> { t, n }
function allow(ip) {
  const now = Date.now(), k = String(ip || '?');
  let h = hits.get(k);
  if (!h || now - h.t >= LIMIT_WINDOW) { h = { t: now, n: 0 }; hits.set(k, h); }
  if (hits.size > 500) { // 防止无限增长
    for (const [x, v] of hits) if (now - v.t >= LIMIT_WINDOW) hits.delete(x);
  }
  if (h.n >= LIMIT_COUNT) return false;
  h.n++; return true;
}

/* ---------- 调用 Azure ---------- */
function azurePost(url, format, ssmlText) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(fail(500, 'Azure 语音地址配置不对')); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:')
      return reject(fail(500, 'Azure 语音地址必须是 http 或 https'));
    const mod = u.protocol === 'http:' ? http : https;
    const body = Buffer.from(ssmlText, 'utf8');
    const label = u.origin + u.pathname;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': KEY,
        'Content-Type': 'application/ssml+xml',
        'Content-Length': body.length,
        'X-Microsoft-OutputFormat': format,
        'User-Agent': 'study-hub-english-tts'
      },
      timeout: TIMEOUT
    }, res => {
      const info = {
        endpoint: label,
        format: format,
        status: res.statusCode,
        requestId: res.headers['apim-request-id'] || res.headers['x-ms-request-id'] || ''
      };
      if (res.statusCode !== 200) {
        let msg = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (msg.length < 400) msg += c; });
        res.on('end', () => {
          info.body = msg.slice(0, 200);
          const e = fail(502,
            `Azure 语音返回 ${res.statusCode}（${u.hostname}）${msg ? '：' + msg.slice(0, 160) : ''}`);
          e.azure = info;
          reject(e);
        });
        return;
      }
      const chunks = []; let size = 0, done = false;
      res.on('data', c => {
        size += c.length;
        if (size > MAX_AUDIO && !done) { done = true; req.destroy(fail(502, '音频太大')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        if (done) return;
        const buf = Buffer.concat(chunks);
        if (!buf.length) {
          const e = fail(502, 'Azure 返回了空音频'); e.azure = info; return reject(e);
        }
        resolve(buf);
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(fail(504, `Azure 语音请求超时（${label}）`)));
    req.on('error', reject);
    req.end(body);
  });
}

/* ---------- 自动探测：找到这个密钥能用的端点 + SSML 写法 ---------- */
let working = null;   // { url, format, style }
let lastProbe = null; // { at, attempts, err }

function recordAttempt(url, style, e) {
  const a = e && e.azure ? e.azure : { status: (e && e.status) || 0 };
  return {
    endpoint: url, style, format: FORMAT,
    status: a.status,
    requestId: a.requestId || '',
    body: (a.body || (e && e.message) || '').slice(0, 160)
  };
}

async function synthOnce(url, format, style, voice, rate, text) {
  return azurePost(url, format, ssml(voice, rate, text, style));
}

/* 返回音频 Buffer；第一次调用会试探可用组合并记住 */
async function resolveAudio(voice, rate, text) {
  if (working) return synthOnce(working.url, working.format, working.style, voice, rate, text);

  // 冷却期：上一次全部组合都失败，短时间内不重复试探，避免每次朗读都等很久
  if (lastProbe && Date.now() - lastProbe.at < PROBE_COOLDOWN) throw lastProbe.err;

  const attempts = [];
  let lastErr = null;
  for (const url of CANDIDATES) {
    let buf;
    try {
      buf = await synthOnce(url, FORMAT, 'none', voice, rate, text);
    } catch (e) {
      attempts.push(recordAttempt(url, 'none', e));
      lastErr = e;
      continue;
    }
    // 端点可用。再确认能不能带语速（保留慢速朗读功能），成功就用带 prosody 的写法
    let style = 'none';
    if (rate !== 1) {
      for (const s of ['number', 'percent']) {
        try {
          buf = await synthOnce(url, FORMAT, s, voice, rate, text);
          style = s;
          break;
        } catch (e) { attempts.push(recordAttempt(url, s, e)); }
      }
    }
    working = { url, format: FORMAT, style };
    console.log('[TTS] 可用组合:', url, '| style=' + style);
    return buf;
  }
  const hostOf = s => { try { return new URL(s).hostname; } catch (e) { return s; } };
  const summary = attempts.map(a => `${hostOf(a.endpoint)}→${a.status}`).join('、');
  const detail = lastErr && lastErr.azure && lastErr.azure.body ? '：' + lastErr.azure.body.slice(0, 80) : '';
  lastErr = fail(502, `Azure 语音未成功（${summary}）${detail}`);
  lastProbe = { at: Date.now(), attempts, err: lastErr };
  console.error('[TTS] 全部组合失败:', JSON.stringify(attempts));
  throw lastErr;
}

/* 返回 { buf, cached }，出错时抛带 status 的 Error */
async function synth(o) {
  if (!KEY) throw fail(503, '服务器上还没有配置 Azure 语音');
  const text = cleanText(o && o.text);
  if (!text) throw fail(400, '朗读内容为空');
  const voice = safeVoice(o && o.voice);
  const rate = safeRate(o && o.rate);
  const k = keyOf(voice, rate, text);
  const hit = cacheGet(k);
  if (hit) return { buf: hit, cached: true };
  if (!allow(o && o.ip)) throw fail(429, '朗读请求太频繁，请稍等一下');
  let p = pending.get(k);
  if (!p) {
    p = resolveAudio(voice, rate, text)
      .then(buf => { cachePut(k, buf); return buf; })
      .finally(() => pending.delete(k));
    pending.set(k, p);
  }
  return { buf: await p, cached: false };
}

function mime() {
  if (/ogg|opus/i.test(FORMAT)) return 'audio/ogg';
  if (/wav|riff|pcm/i.test(FORMAT)) return 'audio/wav';
  if (/webm/i.test(FORMAT)) return 'audio/webm';
  return 'audio/mpeg';
}

function config() {
  return {
    enabled: !!KEY,
    provider: KEY ? 'azure' : 'browser',
    region: KEY ? REGION : '',
    voice: DEFAULT_VOICE,
    voices: VOICES,
    format: FORMAT,
    /* 下面是排错用的诊断信息，不含密钥 */
    endpoint: working ? working.url : CANDIDATES[0],
    active: !!working,
    candidates: CANDIDATES,
    ssmlStyle: working ? working.style : null,
    lastError: lastProbe ? {
      at: new Date(lastProbe.at).toISOString(),
      message: lastProbe.err && lastProbe.err.message,
      attempts: lastProbe.attempts
    } : null
  };
}

module.exports = { synth, config, mime, enabled: () => !!KEY,
  stats: () => ({ entries: cache.size, bytes: cacheBytes, active: !!working }) };
