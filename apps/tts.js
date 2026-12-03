'use strict';
/* Azure 语音（文本转语音）服务端代理 —— 只用 Node 自带模块
 *
 * 为什么放在服务端：
 *  1. Azure 的密钥绝不能写进网页，否则任何人查看源代码就能拿去刷额度；
 *  2. 浏览器只需要播放服务端合成好的 mp3，不再依赖各浏览器自带的
 *     speechSynthesis，Chrome / Safari / 平板 / 老设备听到的声音一致；
 *  3. 同一句话缓存起来，考试模式「听两遍」和反复点读都不重复计费。
 *
 * 配置项（环境变量，见 docker-compose.yml / README.md）：
 *  AZURE_TTS_KEY       语音资源的密钥（留空 = 不启用，自动退回浏览器朗读）
 *  AZURE_TTS_REGION    区域，默认 eastus（也可用 eastasia 等）
 *  AZURE_TTS_RESOURCE  可选：资源的自定义子域名（世纪互联或自定义域时用）
 *  AZURE_TTS_ENDPOINT  可选：完整的合成 URL，填了就以它为准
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
const RESOURCE = (process.env.AZURE_TTS_RESOURCE || '').trim();
const FORMAT = (process.env.AZURE_TTS_FORMAT || 'audio-24khz-48kbitrate-mono-mp3').trim();

const TIMEOUT = 12000;             // 单次合成超时
const MAX_TEXT = 500;              // 一句话的最长字符数
const MAX_AUDIO = 8 * 1024 * 1024; // 单个音频上限
const MAX_CACHE = 400;             // 缓存条数
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
const RATE_MIN = 0.5, RATE_MAX = 2;
const LIMIT_WINDOW = 60 * 1000, LIMIT_COUNT = 120; // 每个 IP 每分钟真实合成次数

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

let endpoint = (process.env.AZURE_TTS_ENDPOINT || '').trim();
if (!endpoint) {
  // 自定义子域名（含世纪互联资源）与区域端点的路径略有不同
  endpoint = RESOURCE
    ? `https://${RESOURCE}.cognitiveservices.azure.com/tts/cognitiveservices/v1`
    : `https://${REGION}.tts.speech.microsoft.com/cognitiveservices/v1`;
}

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
function ssml(voice, rate, text) {
  const lang = voice.slice(0, 5); // en-GB / en-US
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/Synthesis" xml:lang="${lang}">` +
    `<voice name="${voice}"><prosody rate="${rate}">${xmlEsc(text)}</prosody></voice></speak>`;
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
function azurePost(voice, rate, text) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(endpoint); } catch (e) { return reject(fail(500, 'Azure 语音地址配置不对')); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:')
      return reject(fail(500, 'Azure 语音地址必须是 http 或 https'));
    const mod = u.protocol === 'http:' ? http : https;
    const body = Buffer.from(ssml(voice, rate, text), 'utf8');
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': KEY,
        'Content-Type': 'application/ssml+xml',
        'Content-Length': body.length,
        'X-Microsoft-OutputFormat': FORMAT,
        'User-Agent': 'study-hub-english-tts'
      },
      timeout: TIMEOUT
    }, res => {
      if (res.statusCode !== 200) {
        let msg = '';
        res.setEncoding('utf8');
        res.on('data', c => { if (msg.length < 400) msg += c; });
        res.on('end', () => reject(fail(502,
          `Azure 语音返回 ${res.statusCode}${msg ? '：' + msg.slice(0, 160) : ''}`)));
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
        if (!buf.length) return reject(fail(502, 'Azure 返回了空音频'));
        resolve(buf);
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(fail(504, 'Azure 语音请求超时')));
    req.on('error', reject);
    req.end(body);
  });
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
    p = azurePost(voice, rate, text)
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
    format: FORMAT
  };
}

module.exports = { synth, config, mime, enabled: () => !!KEY, stats: () => ({ entries: cache.size, bytes: cacheBytes }) };
