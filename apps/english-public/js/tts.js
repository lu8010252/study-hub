/* 英语语法小课堂：朗读引擎（Azure 语音 + 浏览器自带朗读）
 *
 * 优先用服务器合成好的 mp3（微软 Azure 神经语音）：浏览器只负责播放音频，
 * 不再依赖 speechSynthesis，各浏览器 / 平板听到的声音一致。
 * 没配置 Azure、请求失败、或用户在设置里切回「浏览器自带」时，自动回退到
 * 原来的 speechSynthesis，保证任何情况下都能出声。
 *
 * 由 app.js 调用：TTS.init / setConfig / useAzure / speakSeq / stop / panelHTML
 */
window.TTS = (function () {
  var cfg = { enabled: false, provider: 'browser', region: '', voice: 'en-GB-LibbyNeural', voices: [] };
  var mode = 'azure';            // azure | browser（用户选择）
  var softFail = false;          // 连续失败时本次会话暂时退回浏览器朗读
  var failCount = 0;

  var audio = null, curURL = null, unlocked = false, playing = false;
  var playToken = 0, pendingEnd = null;
  var fcache = new Map(), fpending = new Map();

  function ls(k, v) {
    try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); }
    catch (e) { return null; }
  }
  function h(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function notice(m) { try { if (typeof window.toast === 'function') window.toast(m); } catch (e) {} }

  function ensureAudio() {
    if (audio) return audio;
    audio = document.createElement('audio');
    audio.id = 'eg-tts-audio';
    audio.preload = 'auto';
    audio.setAttribute('playsinline', '');
    audio.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;left:-9999px';
    document.body.appendChild(audio);
    return audio;
  }
  /* 一段 0.1 秒的静音 WAV：在用户第一次点击时播一下，解锁 iOS Safari 等
   * 严格的自动播放限制。之后同一个 audio 元素改 src 继续播放即被允许。 */
  function silenceURL() {
    var n = 800, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
    function w(o, s) { for (var i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i); }
    w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, 8000, true); v.setUint32(28, 8000, true);
    v.setUint16(32, 1, true); v.setUint16(34, 8, true);
    w(36, 'data'); v.setUint32(40, n, true); b.fill(0x80, 44);
    return URL.createObjectURL(new Blob([b], { type: 'audio/wav' }));
  }
  function unlock() {
    if (unlocked) return;
    unlocked = true;
    var a = ensureAudio();
    if (playing) return;         // 正在朗读，别打断
    if (curURL) { try { URL.revokeObjectURL(curURL); } catch (e) {} }
    curURL = silenceURL();
    a.src = curURL;
    var p = a.play();
    if (p && p.then) p.then(function () { if (!playing) { try { a.pause(); } catch (e) {} } }).catch(function () {});
  }

  function init() {
    ensureAudio();
    ['pointerdown', 'touchstart', 'click', 'keydown'].forEach(function (t) {
      document.addEventListener(t, unlock, { capture: true, passive: true });
    });
    var m = ls('eg_tts_mode');
    if (m === 'browser' || m === 'azure') mode = m;
  }
  function setConfig(c) {
    if (!c) return;
    cfg = {
      enabled: !!c.enabled, provider: c.provider || 'browser', region: c.region || '',
      voice: c.voice || 'en-GB-LibbyNeural', voices: Array.isArray(c.voices) ? c.voices : []
    };
    if (!validVoice(ls('eg_tts_voice'))) ls('eg_tts_voice', cfg.voice);
  }
  function validVoice(v) { return !!v && cfg.voices.some(function (x) { return x.id === v; }); }
  function currentVoice() { return validVoice(ls('eg_tts_voice')) ? ls('eg_tts_voice') : cfg.voice; }
  function pairOf(v) {
    var x = cfg.voices.find(function (y) { return y.id === v; });
    if (x && x.pair) return x.pair;
    var other = cfg.voices.find(function (y) { return y.id !== v; });
    return other ? other.id : v;
  }
  function useAzure() { return cfg.enabled && mode === 'azure' && !softFail; }

  function stop() {
    playToken++;
    var a = ensureAudio();
    if (pendingEnd) { var f = pendingEnd; pendingEnd = null; f(); }
    playing = false;
    try { a.pause(); } catch (e) {}
    if (curURL) { try { URL.revokeObjectURL(curURL); } catch (e) {} curURL = null; }
    try { a.removeAttribute('src'); a.load(); } catch (e) {}
  }

  /* 播放一段 mp3；自然播完 resolve(true)，被 stop 打断 resolve(false)，播放失败 reject */
  function playBuf(buf, alive) {
    return new Promise(function (resolve, reject) {
      if (!alive()) return resolve(false);
      var a = ensureAudio(), settled = false;
      if (curURL) { try { URL.revokeObjectURL(curURL); } catch (e) {} }
      curURL = URL.createObjectURL(new Blob([buf], { type: 'audio/mpeg' }));
      playing = true;
      function finish(how) {
        if (settled) return; settled = true;
        playing = false;
        if (pendingEnd === finish) pendingEnd = null;
        a.onended = a.onerror = null;
        if (how === 'error') reject(new Error('音频播放失败'));
        else resolve(how === 'ended');
      }
      pendingEnd = function () { finish('stop'); };
      a.onended = function () { finish('ended'); };
      a.onerror = function () { finish('error'); };
      a.src = curURL;
      var p = a.play();
      if (p && p.catch) p.catch(function () { finish('error'); });
    });
  }

  function fetchAudio(text, voice, rate) {
    var k = voice + '|' + rate + '|' + text;
    if (fcache.has(k)) return Promise.resolve(fcache.get(k));
    if (fpending.has(k)) return fpending.get(k);
    var p = (async function () {
      var r = await fetch('api/tts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: text, voice: voice, rate: rate })
      });
      if (!r.ok) {
        var detail = '';
        try { var j = await r.json(); detail = j && j.error ? String(j.error) : ''; } catch (e) {}
        throw new Error(detail || ('语音服务返回 ' + r.status));
      }
      var ct = r.headers.get('content-type') || '';
      if (!/audio|octet-stream/i.test(ct)) throw new Error('语音服务没返回音频');
      var buf = await r.arrayBuffer();
      if (!buf.byteLength) throw new Error('语音服务返回了空音频');
      fcache.set(k, buf);
      if (fcache.size > 120) fcache.delete(fcache.keys().next().value);
      return buf;
    })().finally(function () { fpending.delete(k); });
    fpending.set(k, p);
    return p;
  }
  function prefetch(text, voice, rate) { fetchAudio(text, voice, rate).catch(function () {}); }

  function markFail(err) {
    failCount++;
    if (failCount >= 2) {
      softFail = true;
      notice('Azure 语音连不上，已改用浏览器朗读');
    } else {
      notice('Azure 语音没连上，已改用浏览器朗读');
    }
    if (typeof console !== 'undefined') console.warn('[TTS]', err && err.message);
  }
  function markOk() { failCount = 0; }

  /* items: [{t:文本, s:说话人 0/1}]；alive() 为 false 时随时中止；
   * onFail(err, 剩余 items) 用于回退到浏览器朗读 */
  function playSeq(items, rate, alive, done, onFail) {
    var useTwo = items.some(function (x) { return x.s; });
    var main = currentVoice(), other = pairOf(main);
    var voiceOf = function (it) { return (useTwo && it.s) ? other : main; };
    var i = 0;
    (function step() {
      if (!alive()) return;
      if (i >= items.length) { if (done) done(); return; }
      var it = items[i++];
      // 提前合成下一句，播放到下一句时几乎零等待
      if (i < items.length) prefetch(items[i].t, voiceOf(items[i]), rate);
      fetchAudio(it.t, voiceOf(it), rate).then(function (buf) {
        if (!alive()) return;
        return playBuf(buf, alive);
      }).then(function () {
        if (!alive()) return;
        markOk();
        var gap = i < items.length ? (items[i].s !== it.s ? 450 : 250) : 0;
        if (gap) return new Promise(function (res) { setTimeout(res, gap); });
      }).then(function () { step(); }).catch(function (err) {
        if (!alive()) return;
        markFail(err);
        if (onFail) onFail(err);
      });
    })();
  }

  function speakSeq(items, rate, done, alive, fallback) {
    playSeq(items, rate, alive, done, function () {
      if (alive() && fallback) fallback();
    });
  }

  function test() {
    var text = 'Hello! This is Microsoft Azure speech.';
    if (!useAzure()) {
      if ('speechSynthesis' in window) {
        try {
          speechSynthesis.cancel();
          var u = new SpeechSynthesisUtterance(text); u.lang = 'en-US'; u.rate = 0.9;
          speechSynthesis.speak(u);
        } catch (e) { notice('这个浏览器不支持朗读'); }
      } else notice('这个浏览器不支持朗读');
      return;
    }
    stop();
    playSeq([{ t: text, s: 0 }], 0.95, function () { return true; }, null,
      function (err) { notice('试听失败：' + ((err && err.message) || '请检查服务器上的 Azure 语音配置')); });
  }

  function panelHTML() {
    var on = useAzure();
    var box;
    if (!cfg.enabled) {
      box = '<div class="box warn"><b>服务器还没配置 Azure 语音</b><br>现在用的是浏览器自带朗读，有些浏览器可能没有英文声音。在 <code>docker-compose.yml</code> 里填 <code>AZURE_TTS_KEY</code> 和 <code>AZURE_TTS_REGION</code> 并重启容器，就会自动改用微软 Azure 语音。</div>';
    } else if (softFail) {
      box = '<div class="box warn"><b>Azure 语音暂时连不上</b><br>已自动退回浏览器自带朗读，不影响做题。修好服务器配置后，点下面的「重试 Azure 语音」即可切回。</div>';
    } else if (on) {
      box = '<div class="box rule"><b>正在用：微软 Azure 语音</b><br>朗读由服务器合成 mp3 后再播放，声音在电脑、平板、各种浏览器里都一样，不依赖浏览器自带的朗读功能。同一句话会缓存，反复听不会重复计费。</div>';
    } else {
      box = '<div class="box rule"><b>正在用：浏览器自带朗读</b><br>不同浏览器的声音可能不一样，个别浏览器可能没有英文声音。</div>';
    }
    var out = '<h2>朗读声音</h2>' + box;
    if (cfg.enabled) {
      out += '<div class="fld"><span class="lb">朗读方式</span><div class="seg">' +
        '<button data-tts="mode" data-v="azure" class="' + (on ? 'on' : '') + '">微软 Azure 语音</button>' +
        '<button data-tts="mode" data-v="browser" class="' + (on ? '' : 'on') + '">浏览器自带</button>' +
        '</div></div>';
      if (cfg.voices.length) {
        out += '<div class="fld"><span class="lb">声音（对话题会自动配一男一女两个声音）</span><div class="alist">' +
          cfg.voices.map(function (v) {
            return '<button class="arow ' + (v.id === currentVoice() ? 'on' : '') + '" data-tts="voice" data-v="' + h(v.id) + '">' +
              h(v.name) + '</button>';
          }).join('') + '</div></div>';
      }
      out += '<div class="row2" style="margin:10px 0"><button class="btn alt" data-tts="test">🔊 试听一句</button>' +
        (softFail ? '<button class="nb" data-tts="retry">重试 Azure 语音</button>' : '') + '</div>';
    }
    out += '<p class="foot">朗读设置保存在这台设备上。Azure 密钥只放在服务器的环境变量里，不会出现在网页中。</p>';
    return out;
  }

  function refresh() {
    if (document.body.dataset.view === 'settings' && typeof window.render === 'function') window.render(false);
  }
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-tts]');
    if (!b) return;
    var a = b.dataset.tts, v = b.dataset.v;
    if (a === 'mode') { mode = v; ls('eg_tts_mode', v); refresh(); }
    else if (a === 'voice') { ls('eg_tts_voice', v); refresh(); }
    else if (a === 'retry') { softFail = false; failCount = 0; mode = 'azure'; ls('eg_tts_mode', 'azure'); refresh(); }
    else if (a === 'test') test();
  });

  return { init: init, setConfig: setConfig, useAzure: useAzure, speakSeq: speakSeq, stop: stop, panelHTML: panelHTML };
})();
