const FPS = 30;
const BUBBLE = 0.28; // camera bubble diameter, as a fraction of the frame's short side
const MARGIN = 0.035; // gap between the bubble and the frame edge, same unit
const MAX_LONG = 1920;
const MAX_SHORT = 1080;
const COUNTDOWN = 3;
const TITLE = document.title;

const $ = (id) => document.getElementById(id);
const app = $('app');
const stage = $('stage');
const screenVideo = $('screenVideo');
const cameraVideo = $('cameraVideo');
const playback = $('playback');
const countdownEl = $('countdown');
const timerEl = $('timer');
const titleEl = $('title');
const emptyEl = $('empty');
const micBtn = $('micBtn');
const camBtn = $('camBtn');
const screenBtn = $('screenBtn');
const recordBtn = $('recordBtn');
const pauseBtn = $('pauseBtn');
const pauseBtns = document.querySelectorAll('.pause-toggle'); // one in the toolbar, one by the timer
const stopBtn = $('stopBtn');
const restartBtn = $('restartBtn');
const settingsBtn = $('settingsBtn');
const retakeBtn = $('retakeBtn');
const downloadBtn = $('downloadBtn');
const metaEl = $('meta');
const settings = $('settings');
const cameraSelect = $('cameraSelect');
const micSelect = $('micSelect');
const toastEl = $('toast');

const canGetMedia = !!navigator.mediaDevices?.getUserMedia;
const canShareScreen = !!navigator.mediaDevices?.getDisplayMedia;
const MIME = pickMime();

const media = { camera: null, mic: null, screen: null }; // live MediaStreams
const pending = new Set(); // kinds waiting on a permission prompt / device start
const prefs = { camera: load('camera'), mic: load('mic') };

// Every recording gets one audio track: mic + shared tab/system audio mixed here.
// Sources plug in and out of it, so the mic can be toggled or swapped mid-recording.
const audio = { ctx: null, dest: null, analyser: null, nodes: {} };
const samples = new Uint8Array(512);

// The recording is a canvas we composite each frame. Frames are driven from a worker because
// rAF and main-thread timers stall when the tab is hidden, which is exactly when you're
// recording another window.
const canvas = document.createElement('canvas');
const paint = canvas.getContext('2d');
const ticker = new Worker(URL.createObjectURL(new Blob(
  ['let id; onmessage = (e) => { clearInterval(id); if (e.data) id = setInterval(() => postMessage(0), e.data); };'],
  { type: 'text/javascript' },
)));
ticker.onmessage = drawFrame;

let state = 'setup'; // setup → countdown → recording → review
let recorder = null;
let chunks = [];
let startedAt = 0; // moved forward on resume, so now − startedAt is the time recorded
let paused = false;
let pausedAt = 0;
let duration = 0;
let timerId = 0;
let countdownId = 0;
let meterId = 0;
let level = 0;
let toastId = 0;
let clipUrl = null;
let saved = true;
let restore = { camera: false, mic: false };

// ---------- Sources ----------

async function startDevices({ camera = false, mic = false }) {
  if (!canGetMedia) return;
  const kinds = [camera && 'camera', mic && 'mic'].filter((k) => k && !media[k] && !pending.has(k));
  if (!kinds.length) return;

  kinds.forEach((k) => pending.add(k));
  render();
  let stream;
  let error;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: kinds.includes('camera') && {
        deviceId: prefs.camera ? { ideal: prefs.camera } : undefined,
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: FPS },
      },
      audio: kinds.includes('mic') && {
        deviceId: prefs.mic ? { ideal: prefs.mic } : undefined,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    error = err;
  }
  kinds.forEach((k) => pending.delete(k));

  if (error && kinds.length > 1 && error.name === 'NotFoundError') {
    // One of the two doesn't exist (e.g. no webcam) — start whichever does.
    for (const k of kinds) await startDevices({ [k]: true });
    return;
  }
  if (error) toast(mediaError(error, kinds));
  else if (state === 'review') stream.getTracks().forEach((t) => t.stop());
  else {
    const [video] = stream.getVideoTracks();
    const [sound] = stream.getAudioTracks();
    if (video) setSource('camera', new MediaStream([video]));
    if (sound) setSource('mic', new MediaStream([sound]));
  }
  render();
}

async function startScreen() {
  if (!canShareScreen || media.screen || pending.has('screen')) return;
  pending.add('screen');
  render();
  try {
    const controller = window.CaptureController ? new CaptureController() : undefined;
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: FPS } },
      audio: true,
      controller,
      selfBrowserSurface: 'exclude',
      surfaceSwitching: 'include',
      systemAudio: 'include',
    });
    // Stay on this tab so you can see the preview and hit record (Chrome otherwise jumps to the shared tab).
    try { controller?.setFocusBehavior('no-focus-change'); } catch {}
    setSource('screen', stream);
  } catch (err) {
    if (err.name !== 'NotAllowedError' && err.name !== 'AbortError') toast('Couldn’t share your screen.');
  }
  pending.delete('screen');
  render();
}

function setSource(kind, stream) {
  stopSource(kind);
  media[kind] = stream;
  if (kind === 'camera') cameraVideo.srcObject = stream;
  if (kind === 'screen') screenVideo.srcObject = stream;
  if (kind !== 'camera') plugAudio(kind, stream);

  const track = kind === 'mic' ? stream.getAudioTracks()[0] : stream.getVideoTracks()[0];
  // Fires when the device is unplugged or the browser's "Stop sharing" button is used.
  track.addEventListener('ended', () => {
    if (media[kind] !== stream) return;
    if (kind === 'screen' && state === 'recording') return stopRecording();
    if (kind === 'screen' && state === 'countdown') cancelCountdown();
    stopSource(kind);
    render();
  });
}

function stopSource(kind) {
  const stream = media[kind];
  if (!stream) return;
  stream.getTracks().forEach((t) => t.stop());
  media[kind] = null;
  if (kind === 'camera') cameraVideo.srcObject = null;
  if (kind === 'screen') screenVideo.srcObject = null;
  unplugAudio(kind);
}

function toggleDevice(kind) {
  if (!media[kind]) return startDevices({ [kind]: true });
  stopSource(kind);
  render();
}

// ---------- Audio ----------

function audioCtx() {
  if (!audio.ctx) {
    audio.ctx = new AudioContext();
    audio.dest = audio.ctx.createMediaStreamDestination();
    audio.analyser = audio.ctx.createAnalyser();
    audio.analyser.fftSize = samples.length;
  }
  if (audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
  return audio.ctx;
}

function plugAudio(kind, stream) {
  unplugAudio(kind);
  if (!stream.getAudioTracks().length) return;
  const node = audioCtx().createMediaStreamSource(stream);
  node.connect(audio.dest);
  if (kind === 'mic') node.connect(audio.analyser);
  audio.nodes[kind] = node;
}

function unplugAudio(kind) {
  audio.nodes[kind]?.disconnect();
  delete audio.nodes[kind];
}

function meter() {
  if (!media.mic) {
    meterId = 0;
    level = 0;
    micBtn.style.setProperty('--level', 0);
    return;
  }
  audio.analyser.getByteTimeDomainData(samples);
  let sum = 0;
  for (const s of samples) sum += (s - 128) ** 2;
  const rms = Math.sqrt(sum / samples.length) / 128;
  level = Math.max(Math.min(1, rms * 5), level * 0.85);
  micBtn.style.setProperty('--level', level.toFixed(3));
  meterId = requestAnimationFrame(meter);
}

// ---------- Compositing ----------

function drawFrame() {
  const { width: w, height: h } = canvas;
  paint.fillStyle = '#000';
  paint.fillRect(0, 0, w, h);
  const cam = media.camera && ready(cameraVideo);
  if (media.screen) {
    if (ready(screenVideo)) drawFit(screenVideo, 0, 0, w, h, Math.min);
    if (cam) drawBubble(w, h);
  } else if (cam) {
    drawFit(cameraVideo, 0, 0, w, h, Math.max);
  }
}

const ready = (video) => video.readyState >= 2 && video.videoWidth > 0;

// Math.min scales the video to fit inside the box; Math.max fills it, cropping the overflow.
function drawFit(video, x, y, w, h, pick) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const s = pick(w / vw, h / vh);
  const sw = Math.min(vw, w / s);
  const sh = Math.min(vh, h / s);
  const dw = sw * s;
  const dh = sh * s;
  paint.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

function drawBubble(w, h) {
  const short = Math.min(w, h);
  const d = short * BUBBLE;
  const m = short * MARGIN;
  const r = d / 2;
  const cx = m + r;
  const cy = h - m - r;
  paint.save();
  paint.beginPath();
  paint.arc(cx, cy, r, 0, Math.PI * 2);
  paint.clip();
  drawFit(cameraVideo, m, h - m - d, d, d, Math.max);
  paint.restore();

  const ring = d * 0.012;
  paint.beginPath();
  paint.arc(cx, cy, r + ring / 2, 0, Math.PI * 2);
  paint.lineWidth = ring;
  paint.strokeStyle = 'rgba(255,255,255,0.85)';
  paint.stroke();
}

// Output resolution: the screen (or camera) size, capped at 1080p. H.264 needs even dimensions.
function frameSize() {
  const video = media.screen ? screenVideo : cameraVideo;
  const w = video.videoWidth || 1280;
  const h = video.videoHeight || 720;
  const scale = Math.min(1, MAX_LONG / Math.max(w, h), MAX_SHORT / Math.min(w, h));
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  return { width: even(w * scale), height: even(h * scale) };
}

// ---------- Recording ----------

function beginCountdown() {
  if (!media.camera && !media.screen) return;
  audioCtx(); // created inside the click so the browser lets it run
  let n = COUNTDOWN;
  setState('countdown');
  showCount(n);
  countdownId = setInterval(() => {
    if (--n > 0) return showCount(n);
    clearInterval(countdownId);
    startRecording();
  }, 1000);
}

function showCount(n) {
  countdownEl.textContent = n;
  countdownEl.animate(
    [{ transform: 'scale(1.5)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }],
    { duration: 300, easing: 'cubic-bezier(.2,.8,.2,1)' },
  );
}

function cancelCountdown() {
  clearInterval(countdownId);
  setState('setup');
}

function startRecording() {
  if (!media.camera && !media.screen) return setState('setup');
  const { width, height } = frameSize();
  canvas.width = width;
  canvas.height = height;
  paint.imageSmoothingQuality = 'high';
  drawFrame();

  const stream = new MediaStream([
    ...canvas.captureStream(FPS).getVideoTracks(),
    ...audio.dest.stream.getAudioTracks(),
  ]);
  try {
    recorder = new MediaRecorder(stream, {
      ...(MIME && { mimeType: MIME }),
      videoBitsPerSecond: Math.min(8e6, Math.max(1.5e6, Math.round(width * height * FPS * 0.08))),
      audioBitsPerSecond: 128e3,
    });
  } catch {
    stream.getVideoTracks().forEach((t) => t.stop());
    toast('This browser can’t record video.');
    return setState('setup');
  }
  chunks = [];
  recorder.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  recorder.onstop = finishRecording;
  recorder.onerror = () => {
    toast('Recording stopped unexpectedly.');
    stopRecording();
  };
  recorder.start(1000);
  ticker.postMessage(1000 / FPS);
  startedAt = performance.now();
  paused = false;
  tick();
  timerId = setInterval(tick, 250);
  setState('recording');
}

function tick() {
  const time = formatTime(elapsed());
  timerEl.textContent = time;
  document.title = `${paused ? 'Paused' : '●'} ${time} · ${TITLE}`;
}

const elapsed = () => ((paused ? pausedAt : performance.now()) - startedAt) / 1000;

function togglePause() {
  if (state !== 'recording') return;
  if (paused) {
    startedAt += performance.now() - pausedAt;
    recorder.resume();
    ticker.postMessage(1000 / FPS);
  } else {
    recorder.pause();
    ticker.postMessage(0); // the recorder drops frames while paused, so don't draw them
    pausedAt = performance.now();
  }
  paused = !paused;
  tick();
  render();
}

function stopRecording() {
  if (state !== 'recording') return;
  duration = elapsed();
  stopClock();
  if (recorder.state !== 'inactive') recorder.stop(); // → finishRecording once the last chunk is flushed
  restore = { camera: !!media.camera, mic: !!media.mic };
  ['camera', 'mic', 'screen'].forEach(stopSource);
  setState('saving');
}

// Throw the clip away and count down to a new one, keeping camera, mic and screen on.
function restartRecording() {
  if (state !== 'recording') return;
  const wasPaused = paused;
  if (!wasPaused) togglePause(); // don't record the time spent on the confirm
  if (!confirm('Discard this clip?')) {
    if (!wasPaused) togglePause();
    return;
  }
  stopClock();
  recorder.onstop = null;
  recorder.ondataavailable = null;
  recorder.stop();
  recorder.stream.getVideoTracks().forEach((t) => t.stop()); // not the audio track: it's reused next time
  recorder = null;
  chunks = [];
  setState('setup');
  beginCountdown(); // stays in setup if the camera and screen are both off
}

function stopClock() {
  clearInterval(timerId);
  ticker.postMessage(0);
  paused = false;
  document.title = TITLE;
}

function finishRecording() {
  const type = (recorder.mimeType || MIME || 'video/webm').split(';')[0];
  recorder.stream.getVideoTracks().forEach((t) => t.stop()); // not the audio track: it's reused next time
  const blob = new Blob(chunks, { type });
  chunks = [];
  recorder = null;

  if (clipUrl) URL.revokeObjectURL(clipUrl);
  clipUrl = URL.createObjectURL(blob);
  playback.src = clipUrl;
  downloadBtn.href = clipUrl;
  downloadBtn.download = `clip-${timestamp()}.${type.includes('mp4') ? 'mp4' : 'webm'}`;
  metaEl.textContent = `${formatTime(duration)} · ${formatSize(blob.size)}`;
  saved = false;
  setState('review');
}

function retake() {
  if (!saved && !confirm('Discard this clip?')) return;
  playback.removeAttribute('src');
  playback.load();
  URL.revokeObjectURL(clipUrl);
  clipUrl = null;
  saved = true;
  setState('setup');
  startDevices(restore);
}

// ---------- UI ----------

function setState(next) {
  state = next;
  render();
}

function render() {
  app.dataset.state = state;
  const idle = !media.camera && !media.screen;

  setToggle(micBtn, 'mic', media.mic ? 'Turn off microphone' : 'Turn on microphone');
  setToggle(camBtn, 'camera', media.camera ? 'Turn off camera' : 'Turn on camera');
  setToggle(screenBtn, 'screen', media.screen ? 'Stop sharing screen' : 'Share screen');
  // While recording, pause takes the screen button's place (it can't change mid-recording anyway).
  screenBtn.hidden = !canShareScreen || state === 'recording';
  if (state !== 'setup') screenBtn.disabled = true;
  pauseBtn.hidden = state !== 'recording';
  const pauseLabel = paused ? 'Resume recording' : 'Pause recording';
  pauseBtns.forEach((btn) => {
    btn.setAttribute('aria-label', pauseLabel);
    btn.dataset.tip = pauseLabel;
  });
  app.classList.toggle('paused', paused);

  const action = { setup: 'Start recording', countdown: 'Cancel', recording: 'Stop recording' }[state] ?? '';
  recordBtn.setAttribute('aria-label', action);
  recordBtn.dataset.tip = action;
  recordBtn.disabled = state === 'saving' || (state === 'setup' && (idle || !window.MediaRecorder));

  stage.classList.toggle('has-camera', !!media.camera);
  stage.classList.toggle('has-screen', !!media.screen);
  stage.classList.toggle('idle', state === 'setup' && idle);
  emptyEl.hidden = state !== 'setup' || !idle;
  titleEl.textContent = state === 'review' ? 'Your clip' : 'Record a clip';

  if (media.mic && !meterId) meterId = requestAnimationFrame(meter);
  fitStage();
}

function setToggle(btn, kind, label) {
  btn.setAttribute('aria-pressed', !!media[kind]);
  btn.setAttribute('aria-label', label);
  btn.dataset.tip = label;
  btn.disabled = pending.has(kind);
}

// Match the stage to what's being shown so the preview is framed exactly like the output.
function fitStage() {
  let w = 16;
  let h = 9;
  if (state === 'recording' || state === 'saving' || state === 'review') {
    ({ width: w, height: h } = canvas);
  } else {
    const video = media.screen ? screenVideo : media.camera ? cameraVideo : null;
    if (video?.videoWidth) {
      w = video.videoWidth;
      h = video.videoHeight;
    }
  }
  stage.style.setProperty('--ar', (w / h).toFixed(4));
}

async function openSettings() {
  const devices = canGetMedia ? await navigator.mediaDevices.enumerateDevices() : [];
  fillSelect(cameraSelect, devices.filter((d) => d.kind === 'videoinput'), 'camera', 'Camera');
  fillSelect(micSelect, devices.filter((d) => d.kind === 'audioinput'), 'mic', 'Microphone');
  settings.showModal();
}

function fillSelect(select, devices, kind, noun) {
  const active = media[kind]?.getTracks()[0].getSettings().deviceId || prefs[kind];
  // Before permission is granted, browsers list devices without ids or names.
  const usable = devices.filter((d) => d.deviceId);
  select.replaceChildren(...usable.map((d, i) =>
    new Option(d.label || `${noun} ${i + 1}`, d.deviceId, false, d.deviceId === active)));
  if (!usable.length) {
    const hint = devices.length ? `Turn on your ${noun.toLowerCase()} to choose one` : `No ${noun.toLowerCase()} found`;
    select.append(new Option(hint, ''));
  }
  select.disabled = !usable.length;
}

async function switchDevice(kind, id) {
  prefs[kind] = id;
  save(kind, id);
  if (!media[kind]) return;
  stopSource(kind);
  await startDevices({ [kind]: true });
}

function toast(message) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toastId);
  toastId = setTimeout(() => { toastEl.hidden = true; }, 5000);
}

function mediaError(err, kinds) {
  const what = kinds.length > 1 ? 'camera and microphone' : kinds[0] === 'camera' ? 'camera' : 'microphone';
  switch (err.name) {
    case 'NotAllowedError': return `Access to your ${what} is blocked. Allow it in your browser’s site settings.`;
    case 'NotFoundError': return `No ${what} found.`;
    case 'NotReadableError': return `Your ${what} is being used by another app.`;
    default: return `Couldn’t start your ${what}.`;
  }
}

// ---------- Helpers ----------

function pickMime() {
  if (!window.MediaRecorder) return '';
  // MP4 first: it plays everywhere (Slack, QuickTime, phones). Firefox only does WebM.
  return [
    'video/mp4;codecs=avc1.640028,mp4a.40.2',
    'video/mp4;codecs=avc1,mp4a.40.2',
    'video/mp4',
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
  ].find((type) => MediaRecorder.isTypeSupported(type)) ?? '';
}

function formatTime(seconds) {
  const s = Math.floor(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatSize(bytes) {
  return bytes < 1e6 ? `${Math.max(1, Math.round(bytes / 1e3))} KB` : `${(bytes / 1e6).toFixed(1)} MB`;
}

function timestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function load(key) {
  try { return localStorage.getItem(`device:${key}`) || ''; } catch { return ''; }
}

function save(key, value) {
  try { localStorage.setItem(`device:${key}`, value); } catch {}
}

// If camera/mic were allowed before, turn them on straight away like Slack does.
async function autoStart() {
  if (!canGetMedia || !navigator.permissions) return;
  const granted = async (name) =>
    (await navigator.permissions.query({ name }).catch(() => null))?.state === 'granted';
  const [camera, mic] = await Promise.all([granted('camera'), granted('microphone')]);
  startDevices({ camera, mic });
}

// ---------- Wire up ----------

micBtn.addEventListener('click', () => toggleDevice('mic'));
camBtn.addEventListener('click', () => toggleDevice('camera'));
screenBtn.addEventListener('click', () => {
  if (!media.screen) return startScreen();
  stopSource('screen');
  render();
});
recordBtn.addEventListener('click', () => {
  if (state === 'setup') beginCountdown();
  else if (state === 'countdown') cancelCountdown();
  else if (state === 'recording') stopRecording();
});
pauseBtns.forEach((btn) => btn.addEventListener('click', togglePause));
stopBtn.addEventListener('click', stopRecording);
restartBtn.addEventListener('click', restartRecording);
$('enableBtn').addEventListener('click', () => startDevices({ camera: true, mic: true }));
$('shareBtn').addEventListener('click', startScreen);
$('shareBtn').hidden = !canShareScreen;
retakeBtn.addEventListener('click', retake);
downloadBtn.addEventListener('click', () => { saved = true; });
settingsBtn.addEventListener('click', openSettings);
settings.addEventListener('click', (e) => { if (e.target === settings) settings.close(); });
cameraSelect.addEventListener('change', () => switchDevice('camera', cameraSelect.value));
micSelect.addEventListener('change', () => switchDevice('mic', micSelect.value));
cameraVideo.addEventListener('resize', fitStage);
screenVideo.addEventListener('resize', fitStage);

// WebM from MediaRecorder has no duration header; seeking to the end makes the browser work it out.
playback.addEventListener('loadedmetadata', () => {
  if (playback.duration !== Infinity) return;
  playback.currentTime = 1e101;
  playback.addEventListener('timeupdate', () => { playback.currentTime = 0; }, { once: true });
});

addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state === 'countdown') cancelCountdown();
});
addEventListener('pointerdown', () => audio.ctx?.resume().catch(() => {}), { passive: true });
addEventListener('beforeunload', (e) => {
  if (state !== 'recording' && saved) return;
  e.preventDefault();
  e.returnValue = '';
});

emptyEl.classList.toggle('insecure', !canGetMedia);
if (canGetMedia && !window.MediaRecorder) toast('This browser can’t record video.');
render();
autoStart();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
