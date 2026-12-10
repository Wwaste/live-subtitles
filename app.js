// 同传字幕：把麦克风或标签页的声音实时送给 Gemini Live Translate，显示原文和译文。
// 协议见 https://ai.google.dev/gemini-api/docs/live-api/live-translate
// 输入：16 kHz、16 位、单声道 PCM，每 100 ms 发一块；输出：24 kHz PCM 语音 + 两路文字转写。
'use strict';

const WS_URL = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

// 代码照 Gemini Live Translate 文档的支持语言表写。中文必须写明字形：
// 只传 'zh' 时文档里没有这个代码，模型会自己挑，实际用下来常常译成繁体。
const LANGUAGES = [
  ['zh-Hans', '简体中文'], ['zh-Hant', '繁體中文'], ['en', 'English'], ['ja', '日本語'], ['ko', '한국어'],
  ['fr', 'Français'], ['de', 'Deutsch'], ['es', 'Español'], ['it', 'Italiano'],
  ['pt-BR', 'Português (Brasil)'], ['pt-PT', 'Português (Portugal)'], ['ru', 'Русский'], ['ar', 'العربية'], ['hi', 'हिन्दी'],
  ['th', 'ไทย'], ['vi', 'Tiếng Việt'], ['id', 'Bahasa Indonesia'], ['tr', 'Türkçe'],
  ['nl', 'Nederlands'], ['pl', 'Polski'], ['uk', 'Українська'], ['sv', 'Svenska'],
];

// 一句话之间停顿多久就另起一段（毫秒）。文字是一小块一小块到的，停顿是最可靠的分句信号。
const PAUSE_SPLIT_MS = 1600;
// 译文已经很长、又刚好以句末标点结尾时，也另起一段，免得一段字幕无限变长。
const LONG_SEGMENT_CHARS = 140;
const SENTENCE_END = /[.!?。！？…]["'”’）)]*\s*$/;

const $ = (id) => document.getElementById(id);
const els = {
  stage: $('stage'), transcript: $('transcript'), empty: $('empty'), stepKey: $('stepKey'),
  error: $('error'), errorText: $('errorText'), retryBtn: $('retryBtn'),
  status: $('status'), startBtn: $('startBtn'), settingsBtn: $('settingsBtn'),
  micField: $('micField'), micSelect: $('micSelect'), targetSelect: $('targetSelect'),
  meterFill: $('meterFill'), elapsed: $('elapsed'), segCount: $('segCount'),
  reconnects: $('reconnects'), reconnectCount: $('reconnectCount'),
  smaller: $('smaller'), bigger: $('bigger'), sizeLabel: $('sizeLabel'),
  mainJump: $('mainJump'), side: $('side'), sideList: $('sideList'), sideJump: $('sideJump'), sideBtn: $('sideBtn'),
  copyBtn: $('copyBtn'), exportBtn: $('exportBtn'), clearBtn: $('clearBtn'),
  settings: $('settings'), settingsForm: $('settingsForm'), apiKey: $('apiKey'),
  modelSelect: $('modelSelect'), playAudio: $('playAudio'), echoTarget: $('echoTarget'),
};

// 浏览器拿到了旧缓存的页面配新脚本时，页面上缺新加的元素。这时绕过缓存重新载入一次，不在半新半旧的页面上运行
if (!els.sideList || !els.mainJump) {
  if (!sessionStorage.getItem('lt.reloaded')) {
    sessionStorage.setItem('lt.reloaded', '1');
    location.replace(location.pathname + '?r=' + Date.now() + location.hash);
  }
  throw new Error('页面和脚本版本不一致，请刷新页面');
}
sessionStorage.removeItem('lt.reloaded');

// ---------- 设置（只存在本机浏览器） ----------
const store = {
  get(k, d) { try { const v = localStorage.getItem('lt.' + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('lt.' + k, JSON.stringify(v)); } catch { /* 隐私模式下忽略 */ } },
};
const prefs = {
  apiKey: store.get('apiKey', ''),
  model: store.get('model', 'gemini-4-live-translate'),
  // 旧版本存的是文档里没有的 'zh'、'pt'，读出来时换成对应的有效代码
  target: ({ zh: 'zh-Hans', pt: 'pt-BR' })[store.get('target', 'zh-Hans')] || store.get('target', 'zh-Hans'),
  source: store.get('source', 'mic'),
  micId: store.get('micId', ''),
  playAudio: store.get('playAudio', false),
  echoTarget: store.get('echoTarget', false),
  view: store.get('view', 'both'),
  size: store.get('size', 34),
  side: store.get('side', true),
};

// ---------- 运行状态 ----------
const state = {
  running: false,
  ws: null,
  ready: false,           // 收到 setupComplete 之后才发音频
  stream: null,           // 采音的 MediaStream
  audioCtx: null,
  worklet: null,
  wakeLock: null,         // 屏幕常亮锁（iPad、手机上防止锁屏打断收音）
  playCtx: null, playAt: 0,
  startedAt: 0, timer: null,
  reconnects: 0,
  segments: [],           // { rel: 距开始的毫秒数, orig: '', trans: '' }
  lastTextAt: 0,
  splitNext: false,
  pending: [],            // 连接还没就绪时攒下的音频块（最多保留 3 秒）
  stopping: false,
};

// ---------- 初始化界面 ----------
for (const [code, name] of LANGUAGES) {
  const o = document.createElement('option');
  o.value = code; o.textContent = name;
  els.targetSelect.append(o);
}
els.targetSelect.value = prefs.target;
els.modelSelect.value = prefs.model;
els.playAudio.checked = prefs.playAudio;
els.echoTarget.checked = prefs.echoTarget;
// iPad、iPhone 的 Safari 没有 getDisplayMedia，抓不到标签页声音，只留麦克风
const canShareTab = typeof navigator.mediaDevices?.getDisplayMedia === 'function';
if (!canShareTab) {
  document.querySelector('.seg[aria-label="声音来源"]').hidden = true;
  if (prefs.source === 'tab') prefs.source = 'mic';
}
setSource(prefs.source, false);
setView(prefs.view);
setSide(prefs.side);
setSize(prefs.size);
refreshKeyStep();
listMics();

function refreshKeyStep() { els.stepKey.classList.toggle('done', !!prefs.apiKey); }

async function listMics() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const devices = await navigator.mediaDevices.enumerateDevices();
  const mics = devices.filter((d) => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
  els.micSelect.length = 1;
  mics.forEach((d, i) => {
    const o = document.createElement('option');
    o.value = d.deviceId; o.textContent = d.label || `麦克风 ${i + 1}`;
    els.micSelect.append(o);
  });
  els.micSelect.value = mics.some((d) => d.deviceId === prefs.micId) ? prefs.micId : '';
}
navigator.mediaDevices?.addEventListener?.('devicechange', listMics);

function setSource(src, save = true) {
  prefs.source = src;
  if (save) store.set('source', src);
  document.querySelectorAll('[data-source]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.source === src)));
  els.micField.hidden = src !== 'mic';
}
function setView(v) {
  prefs.view = v; store.set('view', v);
  document.body.dataset.view = v;
  document.querySelectorAll('[data-view]').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.view === v)));
}
function setSide(on) {
  prefs.side = on; store.set('side', on);
  document.body.dataset.side = on ? 'on' : 'off';
  els.sideBtn.setAttribute('aria-pressed', String(on));
}
function setSize(px) {
  prefs.size = Math.max(20, Math.min(64, px)); store.set('size', prefs.size);
  document.documentElement.style.setProperty('--sub', prefs.size + 'px');
  els.sizeLabel.textContent = prefs.size;
}

document.querySelectorAll('[data-source]').forEach((b) => b.addEventListener('click', () => {
  if (state.running) return;
  setSource(b.dataset.source);
}));
document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));
els.sideBtn.addEventListener('click', () => { setSide(!prefs.side); if (prefs.side) sideFollow.resume(); });
els.smaller.addEventListener('click', () => setSize(prefs.size - 2));
els.bigger.addEventListener('click', () => setSize(prefs.size + 2));
els.micSelect.addEventListener('change', () => { prefs.micId = els.micSelect.value; store.set('micId', prefs.micId); });
els.targetSelect.addEventListener('change', () => {
  prefs.target = els.targetSelect.value; store.set('target', prefs.target);
  // 目标语言写在会话开头的 setup 里，运行中改了就换一条连接
  if (state.running) reconnect('已切换目标语言');
});

function openSettings() {
  els.apiKey.value = prefs.apiKey;
  els.settings.showModal();
  if (!prefs.apiKey) els.apiKey.focus();
}
els.settingsBtn.addEventListener('click', openSettings);
document.querySelectorAll('[data-open-settings]').forEach((b) => b.addEventListener('click', openSettings));
els.settingsForm.addEventListener('submit', () => {
  const modelChanged = els.modelSelect.value !== prefs.model;
  const echoChanged = els.echoTarget.checked !== prefs.echoTarget;
  prefs.apiKey = els.apiKey.value.trim(); store.set('apiKey', prefs.apiKey);
  prefs.model = els.modelSelect.value; store.set('model', prefs.model);
  prefs.playAudio = els.playAudio.checked; store.set('playAudio', prefs.playAudio);
  prefs.echoTarget = els.echoTarget.checked; store.set('echoTarget', prefs.echoTarget);
  refreshKeyStep();
  if (state.running && prefs.playAudio) ensurePlayCtx();   // 趁这次点击把播放用的音频启动起来
  if (state.running && (modelChanged || echoChanged)) reconnect('设置已更新');
});

els.startBtn.addEventListener('click', () => (state.running ? stop() : start()));
els.retryBtn.addEventListener('click', () => { hideError(); start(); });
els.clearBtn.addEventListener('click', () => {
  state.segments = []; els.transcript.textContent = ''; els.sideList.textContent = ''; updateCounts();
  mainFollow.resume(); sideFollow.resume();
  els.stage.classList.toggle('has-content', state.running);
});
els.copyBtn.addEventListener('click', async () => {
  const text = transcriptText();
  if (!text) return;
  await navigator.clipboard.writeText(text);
  flash(els.copyBtn, '已复制');
});
els.exportBtn.addEventListener('click', () => {
  const text = transcriptText();
  if (!text) return;
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const a = document.createElement('a');
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  a.href = URL.createObjectURL(blob);
  a.download = `字幕-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
function flash(btn, text) {
  const old = btn.textContent; btn.textContent = text;
  setTimeout(() => { btn.textContent = old; }, 1200);
}

// ---------- 开始与停止 ----------
async function start() {
  hideError();
  if (!prefs.apiKey) { openSettings(); return; }
  state.stopping = false;
  setStatus('正在取声音…');
  // Safari 只在用户点击的那一刻允许启动音频，所以先建好 AudioContext，再去等麦克风权限
  const ctx = new AudioContext({ latencyHint: 'interactive' });
  ctx.resume();
  if (prefs.playAudio) ensurePlayCtx();
  try {
    state.stream = await getAudioStream();
  } catch (err) {
    ctx.close();
    setStatus('未开始');
    showError(audioErrorText(err));
    return;
  }
  state.running = true;
  els.startBtn.textContent = '停止';
  els.startBtn.dataset.running = 'true';
  els.stage.classList.add('has-content');
  state.reconnects = 0; els.reconnects.hidden = true;
  state.startedAt = Date.now();
  state.timer = setInterval(updateElapsed, 1000);
  updateElapsed();
  try {
    await startCapture(ctx, state.stream);
  } catch (err) {
    stop('未开始');
    showError('启动采音失败：' + (err?.message || err));
    return;
  }
  connect();
  listMics();
  keepAwake();
}

function stop(message) {
  state.stopping = true;
  state.running = false;
  state.ready = false;
  clearInterval(state.timer);
  if (state.ws) { try { state.ws.close(1000); } catch { /* 已关闭 */ } state.ws = null; }
  if (state.worklet) { state.worklet.port.onmessage = null; state.worklet.disconnect(); state.worklet = null; }
  if (state.audioCtx) { state.audioCtx.close(); state.audioCtx = null; }
  if (state.stream) { state.stream.getTracks().forEach((t) => t.stop()); state.stream = null; }
  if (state.playCtx) { state.playCtx.close(); state.playCtx = null; }
  if (state.wakeLock) { state.wakeLock.release().catch(() => {}); state.wakeLock = null; }
  state.pending = [];
  els.meterFill.style.transform = 'scaleX(0)';
  els.startBtn.textContent = '开始收听';
  delete els.startBtn.dataset.running;
  setStatus(message || '已停止');
  if (!state.segments.length) els.stage.classList.remove('has-content');
  markCurrent();
}

async function getAudioStream() {
  if (prefs.source === 'tab') {
    // Chrome 要求同时请求画面；拿到后马上把画面轨道停掉，只留声音
    const s = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      systemAudio: 'include',
      preferCurrentTab: false,
    });
    s.getVideoTracks().forEach((t) => t.stop());
    if (!s.getAudioTracks().length) {
      throw Object.assign(new Error('no-audio'), { name: 'NoTabAudio' });
    }
    s.getAudioTracks()[0].addEventListener('ended', () => { if (state.running) stop('共享已结束'); });
    return new MediaStream(s.getAudioTracks());
  }
  const s = await navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: prefs.micId ? { exact: prefs.micId } : undefined,
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  // iPad 上切到别的 App、来电或锁屏时，系统会把麦克风收回去
  s.getAudioTracks()[0]?.addEventListener('ended', () => {
    if (state.running) stop('麦克风被系统收回了，点“开始收听”继续');
  });
  return s;
}

function audioErrorText(err) {
  if (err?.name === 'NoTabAudio') return '共享时没有带上声音。重新开始，在弹窗里选标签页，并勾选“共享标签页音频”。';
  if (err?.name === 'NotAllowedError') return prefs.source === 'tab' ? '取消了共享，或浏览器不允许共享屏幕。' : '浏览器没有拿到麦克风权限。在地址栏左侧的权限设置里允许麦克风后重试。';
  if (err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError') return '找不到选中的麦克风，换一个设备再试。';
  return '取声音失败：' + (err?.message || err);
}

// ---------- 采音：AudioWorklet 把设备采样率的声音降到 16 kHz、转成 16 位 PCM，每 100 ms 一块 ----------
// 不让浏览器按 16 kHz 建 AudioContext 去重采样：Chrome 做得好，Safari 在这一步不可靠。
// 这里按设备原本的采样率（多为 48 kHz 或 44.1 kHz）收进来，每凑够 sampleRate/16000 个样本取一次平均，
// 平均本身也起到低通的作用，避免降采样后出现混叠。
const WORKLET_SRC = `
class PcmChunker extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 16000;
    this.pos = 0; this.acc = 0; this.cnt = 0;
    this.buf = new Int16Array(1600); this.n = 0; this.sum = 0;
  }
  push(s) {
    s = Math.max(-1, Math.min(1, s));
    this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
    this.sum += s * s;
    if (this.n === this.buf.length) {
      const rms = Math.sqrt(this.sum / this.n);
      this.port.postMessage({ pcm: this.buf.buffer, rms }, [this.buf.buffer]);
      this.buf = new Int16Array(1600); this.n = 0; this.sum = 0;
    }
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.acc += ch[i]; this.cnt++; this.pos += 1;
      if (this.pos >= this.step) {
        this.pos -= this.step;
        this.push(this.acc / this.cnt);
        this.acc = 0; this.cnt = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm-chunker', PcmChunker);
`;

async function startCapture(ctx, stream) {
  if (ctx.state === 'suspended') await ctx.resume();
  const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
  await ctx.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'pcm-chunker');
  const sink = ctx.createGain(); sink.gain.value = 0;   // 不回放自己的声音，只为让节点持续运行
  src.connect(node).connect(sink).connect(ctx.destination);
  node.port.onmessage = (e) => onChunk(e.data.pcm, e.data.rms);
  state.audioCtx = ctx; state.worklet = node;
}

// ---------- 屏幕常亮，以及切回前台后的恢复 ----------
async function keepAwake() {
  if (!('wakeLock' in navigator) || state.wakeLock || document.visibilityState !== 'visible') return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
    state.wakeLock.addEventListener('release', () => { state.wakeLock = null; });
  } catch { /* 省电模式或浏览器不支持时拿不到，不影响收音 */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !state.running) return;
  keepAwake();
  // Safari 切回前台时，AudioContext 可能停在 suspended 或 interrupted
  if (state.audioCtx && state.audioCtx.state !== 'running') state.audioCtx.resume().catch(() => {});
  if (state.playCtx && state.playCtx.state !== 'running') state.playCtx.resume().catch(() => {});
});

function onChunk(pcm, rms) {
  const level = Math.min(1, Math.sqrt(rms) * 2.2);
  els.meterFill.style.transform = `scaleX(${level.toFixed(3)})`;
  const b64 = toBase64(pcm);
  if (state.ready && state.ws?.readyState === WebSocket.OPEN) {
    sendAudio(b64);
  } else {
    state.pending.push(b64);
    if (state.pending.length > 30) state.pending.shift();
  }
}

function sendAudio(b64) {
  state.ws.send(JSON.stringify({ realtimeInput: { audio: { data: b64, mimeType: 'audio/pcm;rate=16000' } } }));
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------- 连接 Gemini ----------
function connect() {
  state.ready = false;
  setStatus('正在连接…');
  const ws = new WebSocket(`${WS_URL}?key=${encodeURIComponent(prefs.apiKey)}`);
  state.ws = ws;

  ws.onopen = () => {
    const setup = {
      setup: {
        model: `models/${prefs.model}`,
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        generationConfig: {
          responseModalities: ['AUDIO'],
          translationConfig: { targetLanguageCode: prefs.target, echoTargetLanguage: prefs.echoTarget },
        },
      },
    };
    ws.send(JSON.stringify(setup));
  };

  ws.onmessage = async (ev) => {
    if (ws !== state.ws) return;
    let msg;
    try {
      const text = typeof ev.data === 'string' ? ev.data : await ev.data.text();
      msg = JSON.parse(text);
    } catch { return; }
    handleMessage(msg);
  };

  ws.onclose = (ev) => {
    if (ws !== state.ws) return;      // 旧连接，已被替换
    state.ready = false;
    if (!state.running || state.stopping) return;
    if (ev.code === 1000 && !ev.reason) { reconnect(); return; }
    const reason = ev.reason || `连接断开（代码 ${ev.code}）`;
    // 密钥、模型名或参数错误时重连也没用，直接停下来报错
    if (/api key|permission|not found|invalid|unsupported|quota|billing|exceeded/i.test(reason) || ev.code === 1007 || ev.code === 1008) {
      stop('出错，已停止');
      setStatus('出错', 'error');
      showError(explainClose(reason));
      return;
    }
    reconnect();
  };
}

function explainClose(reason) {
  if (/api key not valid|API_KEY_INVALID/i.test(reason)) return 'API key 无效，请在设置里检查。（' + reason + '）';
  if (/quota|exceeded|429/i.test(reason)) return '额度用完或请求太频繁。（' + reason + '）';
  if (/not found|not supported/i.test(reason)) return '这个模型现在用不了，换一个模型试试。（' + reason + '）';
  return 'Gemini 关闭了连接：' + reason;
}

function handleMessage(msg) {
  if (msg.setupComplete) {
    state.ready = true;
    setStatus('正在收听', 'live');
    for (const b64 of state.pending) sendAudio(b64);
    state.pending = [];
    return;
  }
  if (msg.goAway) { reconnect(); return; }   // 服务器提前告知要断开，换一条新连接
  const sc = msg.serverContent;
  if (!sc) return;
  if (sc.inputTranscription?.text) addText('orig', sc.inputTranscription.text);
  if (sc.outputTranscription?.text) addText('trans', sc.outputTranscription.text);
  if (prefs.playAudio && sc.modelTurn?.parts) {
    for (const p of sc.modelTurn.parts) if (p.inlineData?.data) playPcm(p.inlineData.data);
  }
}

let reconnectTimer = null;
function reconnect(note) {
  if (!state.running || reconnectTimer) return;
  const old = state.ws;
  state.ws = null;
  state.ready = false;
  if (old) { try { old.close(1000); } catch { /* 忽略 */ } }
  state.reconnects += 1;
  els.reconnectCount.textContent = state.reconnects;
  els.reconnects.hidden = false;
  state.splitNext = true;
  setStatus(note ? `${note}，正在重连…` : '正在重连…');
  reconnectTimer = setTimeout(() => { reconnectTimer = null; if (state.running) connect(); }, 300);
}

// ---------- 播放译出的语音（可选） ----------
// 播放用设备默认采样率的 AudioContext，24 kHz 的缓冲交给浏览器换算，Safari 上更稳
function ensurePlayCtx() {
  if (!state.playCtx) { state.playCtx = new AudioContext(); state.playAt = 0; state.playCtx.resume(); }
  return state.playCtx;
}
function playPcm(b64) {
  const ctx = ensurePlayCtx();
  const bin = atob(b64);
  const n = bin.length >> 1;
  const buf = ctx.createBuffer(1, n, 24000);
  const ch = buf.getChannelData(0);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    ch[i] = v / 0x8000;
  }
  const src = ctx.createBufferSource();
  src.buffer = buf; src.connect(ctx.destination);
  const at = Math.max(ctx.currentTime + 0.05, state.playAt);
  src.start(at);
  state.playAt = at + buf.duration;
}

// ---------- 字幕分段与渲染 ----------
function addText(kind, text) {
  const now = Date.now();
  let seg = state.segments[state.segments.length - 1];
  const gap = now - state.lastTextAt;
  if (!seg || state.splitNext || (gap > PAUSE_SPLIT_MS && (seg.orig || seg.trans))) {
    seg = { rel: now - state.startedAt, orig: '', trans: '' };
    state.segments.push(seg);
    state.splitNext = false;
    renderNewSegment(seg);
  }
  seg[kind] = joinText(seg[kind], text);
  state.lastTextAt = now;
  if (kind === 'trans' && seg.trans.length > LONG_SEGMENT_CHARS && SENTENCE_END.test(seg.trans)) state.splitNext = true;
  updateSegment(seg);
}

// 转写片段一般自带前导空格；中日文不需要空格，这里只做最小拼接
function joinText(a, b) {
  if (!a) return b.replace(/^\s+/, '');
  return a + b;
}

function renderNewSegment(seg) {
  const item = document.createElement('article');
  item.className = 'seg-item';
  const time = document.createElement('div');
  time.className = 'seg-time num';
  time.textContent = clock(seg.rel);
  const orig = document.createElement('p'); orig.className = 'seg-orig';
  const trans = document.createElement('p'); trans.className = 'seg-trans';
  trans.lang = prefs.target;
  item.append(time, orig, trans);
  seg.el = item;
  els.transcript.append(item);

  // 右侧译文栏里的同一段：时间不参与选中，复制出来只有译文
  const line = document.createElement('p'); line.className = 'side-item';
  const t2 = document.createElement('span'); t2.className = 'side-time num'; t2.textContent = clock(seg.rel);
  const text = document.createElement('span'); text.className = 'side-text'; text.lang = prefs.target;
  line.append(t2, text);
  seg.sideEl = line;
  els.sideList.append(line);

  seg.fresh = true;
  markCurrent();
  updateCounts();
}

function updateSegment(seg) {
  setText(seg.el.querySelector('.seg-orig'), seg.orig);
  setText(seg.el.querySelector('.seg-trans'), seg.trans);
  setText(seg.sideEl.querySelector('.side-text'), seg.trans);
  mainFollow.afterUpdate(seg.fresh);
  sideFollow.afterUpdate(seg.fresh);
  seg.fresh = false;
}

// 新到的字只追加在后面，不整段重写：整段重写会把用户正在选中的文字冲掉
function setText(el, text) {
  const cur = el.textContent;
  if (text === cur) return;
  if (cur && text.startsWith(cur)) el.append(text.slice(cur.length));
  else el.textContent = text;
}

// 最后一段用大字显示。用户正选着某一段时，那一段先保持原样，免得字在手指下面突然变小
function markCurrent() {
  const items = els.transcript.querySelectorAll('.seg-item');
  const sel = getSelection();
  const held = sel && !sel.isCollapsed && sel.anchorNode ? sel.anchorNode.parentElement?.closest('.seg-item') : null;
  items.forEach((el, i) => el.classList.toggle('current', i === items.length - 1 || el === held));
}

// ---------- 跟随滚动：在最底部时跟着新字幕走；点一下、选字或往上翻就停住；滑回最底部再接着走 ----------
function makeFollower(scroller, jumpBtn, growsFromBottom) {
  const f = { follow: true, unseen: 0 };
  let lastTop = 0, touchedAt = 0;
  const gap = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  const showJump = () => {
    jumpBtn.hidden = f.follow;
    jumpBtn.textContent = f.unseen ? `回到最新 · 新增 ${f.unseen} 段` : '回到最新';
  };
  f.pause = () => {
    if (!f.follow) return;
    f.follow = false; f.unseen = 0;
    if (growsFromBottom) {
      const first = scroller.firstElementChild;
      const pad = parseFloat(getComputedStyle(scroller).paddingTop) || 0;
      const h = first ? first.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - pad : 0;
      scroller.style.setProperty('--spacer', Math.max(0, h) + 'px');
      scroller.classList.add('held');
    }
    showJump();
  };
  f.resume = () => {
    f.follow = true; f.unseen = 0;
    scroller.classList.remove('held');
    scroller.scrollTop = scroller.scrollHeight;
    lastTop = scroller.scrollTop;
    showJump();
    markCurrent();
  };
  f.afterUpdate = (fresh) => {
    if (f.follow) { scroller.scrollTop = scroller.scrollHeight; lastTop = scroller.scrollTop; }
    else if (fresh) { f.unseen++; showJump(); }
  };
  const touched = () => { touchedAt = Date.now(); };
  scroller.addEventListener('pointerdown', () => { touched(); f.pause(); });
  scroller.addEventListener('wheel', touched, { passive: true });
  scroller.addEventListener('touchmove', touched, { passive: true });
  scroller.addEventListener('keydown', touched);
  scroller.addEventListener('scroll', () => {
    const top = scroller.scrollTop;
    const down = top > lastTop;
    lastTop = top;
    const byUser = Date.now() - touchedAt < 1500;   // 只认用户自己的滚动，程序跳到底部不算
    if (!byUser) return;
    if (f.follow && !down && gap() > 40) f.pause();
    else if (!f.follow && down && gap() < 8) f.resume();
  }, { passive: true });
  jumpBtn.addEventListener('click', f.resume);
  return f;
}
const mainFollow = makeFollower(els.transcript, els.mainJump, true);
const sideFollow = makeFollower(els.sideList, els.sideJump, false);

// 用键盘或拖动选字时也停住；选区消失后把大字样式还给最后一段
document.addEventListener('selectionchange', () => {
  const sel = getSelection();
  if (sel && !sel.isCollapsed && sel.anchorNode) {
    if (els.transcript.contains(sel.anchorNode)) mainFollow.pause();
    if (els.sideList.contains(sel.anchorNode)) sideFollow.pause();
  }
  markCurrent();
});

function transcriptText() {
  return state.segments
    .filter((s) => s.orig || s.trans)
    .map((s) => `[${clock(s.rel)}]\n${s.orig.trim()}\n${s.trans.trim()}`)
    .join('\n\n');
}

// ---------- 小工具 ----------
function clock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${m}:${String(ss).padStart(2, '0')}`;
}
function updateElapsed() { els.elapsed.textContent = clock(Date.now() - state.startedAt); }
function updateCounts() { els.segCount.textContent = state.segments.length; }
function setStatus(text, kind) {
  els.status.textContent = text;
  if (kind) els.status.dataset.state = kind; else delete els.status.dataset.state;
}
function showError(text) { els.errorText.textContent = text; els.error.hidden = false; }
function hideError() { els.error.hidden = true; }

// ---------- 演示：地址后加 ?demo 可在不连接的情况下看字幕排版（示例内容，非真实转写） ----------
if (new URLSearchParams(location.search).has('demo')) {
  const sample = [
    [4000, 'Good morning, everyone. Today we are going to look at how stem cells divide in the intestinal crypt.', '大家早上好。今天我们来看肠道隐窝里的干细胞是怎么分裂的。'],
    [13000, 'Each crypt holds roughly fourteen to sixteen stem cells at its base.', '每个隐窝的底部大约有十四到十六个干细胞。'],
    [21000, 'And the interesting part is that they compete with each other, neutrally, over time.', '有意思的是，它们会随着时间彼此竞争，而且这种竞争是中性的。'],
    [31000, 'So if we tag one cell, after a few months its descendants may take over the whole crypt,', '所以如果我们标记一个细胞，几个月后它的后代可能会占满整个隐窝，'],
  ];
  state.startedAt = Date.now() - 38000;
  for (const [rel, o, t] of sample) {
    const seg = { rel, orig: o, trans: t };
    state.segments.push(seg);
    renderNewSegment(seg);
    updateSegment(seg);
  }
  els.stage.classList.add('has-content');
  els.elapsed.textContent = clock(38000);
  els.meterFill.style.transform = 'scaleX(0.42)';
  setStatus('演示内容', 'live');
}
