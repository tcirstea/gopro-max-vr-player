import {createRenderer} from '../renderer.js?v=planar2';
import {createPlaybackDiagnostics,downloadPlaybackDiagnostics} from './playback-diagnostics.mjs?v=planar2';

const $ = id => document.getElementById(id);
const canvas = $('view'), play = $('play'), size = $('size');
const isolated = globalThis.crossOriginIsolated === true;
const threads = $('threads'), multicore = $('multicore');
const shader = $('shader'), mirror = $('mirror'), download = $('diagnostics');
const views = [document.createElement('canvas'),document.createElement('canvas')];
const contexts = views.map(view => view.getContext('2d', {alpha:false}));
const AHEAD_SECONDS = 3, START_SECONDS = 2, REFILL_SECONDS = 1;
const MAX_QUEUE_BYTES = 256 * 1024 ** 2, MAX_PAIRS = 180, BATCH_PAIRS = 6;
const CONTEXT_LOST = 'Graphics context lost. Reload this page to restore the viewer.';
let renderer, worker, selected, queue, pending, done, playing = false, ready = false, ended = false, waiting = false, graphicsLost = false, mediaId = 0;
let diag, diagMirror = false, requestTime, requested, actualShader;
let capacity, pairBytes, queuedBytes, firstTime = null, lastTime = null, nextDue = null, sourceFPS = 0, decoded = 0, shown = 0, stalls = 0, decodeMS = 0;

function note(message) {
  const status = $('status');
  if (status.textContent !== message) status.textContent = message;
}
function metrics() {
  $('source').textContent = sourceFPS ? `${sourceFPS.toFixed(2)} fps` : '–';
  $('decode').textContent = decodeMS ? `${(1000*decoded/decodeMS).toFixed(1)} pairs/s` : '–';
  $('shown').textContent = ready ? String(shown) : '–';
  $('stalls').textContent = ready ? String(stalls) : '–';
  play.disabled = !ready;
  play.textContent = ended ? 'Replay' : playing ? 'Pause' : 'Play';
  download.disabled = !diag;
}
function stopWorker() { worker?.terminate(); worker = null; }
function fail(message) {
  stopWorker();
  diag?.stall(false);
  queue = []; queuedBytes = 0; pending = ready = playing = false;
  note(message);
  metrics();
}
function fill() {
  if (!worker || done || pending) return;
  const byteRoom = pairBytes ? Math.floor((MAX_QUEUE_BYTES - queuedBytes) / pairBytes) : 1;
  const count = Math.min(BATCH_PAIRS, capacity - queue.length, byteRoom);
  if (count <= 0) return;
  pending = true;
  requested = count; requestTime = performance.now();
  worker.postMessage({type:'read', count});
}
function display(pair) {
  if (pair.colors) { renderer.setStereoFlatYUV(pair.width,pair.height,pair.eyes,pair.colors); return; }
  for (let i=0; i<2; i++) {
    const view = views[i];
    if (view.width !== pair.width || view.height !== pair.height) {
      view.width = pair.width; view.height = pair.height;
    }
    contexts[i].putImageData(new ImageData(new Uint8ClampedArray(pair.eyes[i]), pair.width, pair.height), 0, 0);
  }
  renderer.setStereoFlatSources(...views);
}
function load(file, autoplay = false) {
  if (!renderer) return;
  if (graphicsLost) { fail(CONTEXT_LOST); return; }
  selected = file;
  stopWorker();
  mediaId++;
  diagMirror = mirror.checked;
  const settings = {width:Number(size.value),threads:isolated ? Number(threads.value) : 1,shader:shader.checked,mirror:diagMirror};
  const nextDiag = createPlaybackDiagnostics(settings);
  const rawSnapshot = nextDiag.snapshot.bind(nextDiag);
  nextDiag.snapshot = () => {
    const data = rawSnapshot();
    if (data?.configuration) data.configuration.mirror = diagMirror;
    return data;
  };
  diag = nextDiag;
  actualShader = null;
  queue = [];
  capacity = 1;
  pairBytes = queuedBytes = 0;
  pending = done = ready = ended = waiting = false;
  playing = autoplay;
  sourceFPS = decoded = shown = stalls = decodeMS = 0;
  firstTime = lastTime = nextDue = null;
  for (const view of views) { view.width = 16; view.height = 9; }
  // Throws after a graphics-context loss, when no decoded frame could be shown.
  try { renderer.setStereoFlatSources(...views); } catch (error) { fail(error.message); return; }
  note('Opening the MOV and decoding both eyes…');
  metrics();
  const current = worker = new Worker(new URL('./decoder-worker.mjs?v=planar2', import.meta.url), {type:'module'});
  current.onerror = () => { if (worker === current) fail('Could not start the spatial decoder. Try an up-to-date Chrome or Edge and reload.'); };
  current.onmessage = ({data}) => {
    if (worker !== current) return;
    if (data.type === 'opened') {
      sourceFPS = data.fps;
      diag.source(sourceFPS);
      fill();
    } else if (data.type === 'frames') {
      pending = false;
      const roundTripMs = performance.now()-requestTime;
      done = data.ended;
      if (done) stopWorker();
      decodeMS += data.milliseconds;
      decoded += data.list.length;
      for (const pair of data.list) {
        if (!Number.isFinite(pair.time) || (lastTime !== null && pair.time <= lastTime)) {
          fail('The decoder emitted out-of-order stereo timestamps.'); return;
        }
        const bytes = pair.eyes.reduce((total, eye) => total + eye.byteLength, 0);
        if (firstTime === null) {
          firstTime = pair.time;
          pairBytes = bytes;
          actualShader = Boolean(pair.colors);
          diag.actualShader(actualShader);
          capacity = Math.min(MAX_PAIRS, Math.ceil(AHEAD_SECONDS * (sourceFPS || 30)), Math.floor(MAX_QUEUE_BYTES / bytes));
        }
        if (!bytes || bytes !== pairBytes || queuedBytes + bytes > MAX_QUEUE_BYTES) {
          fail('The decoded stereo frames do not fit the buffer. Try a smaller output size.'); return;
        }
        lastTime = pair.time;
        queuedBytes += bytes;
        queue.push(pair);
      }
      diag.batch({requested,pairs:data.list.length,workerMs:data.milliseconds,roundTripMs,stages:data.stages,queue:queue.length});
      if (!ready && queue.length) {
        ready = true;
        try { display(queue[0]); } catch (error) { fail(error.message); return; }
        note(playing ? 'Buffering both eyes…' : settings.shader && !actualShader ? 'CPU fallback for this pixel format. Press Play or enter VR.' : 'Both eyes decoded. Press Play or enter VR.');
      } else if (!ready && done) {
        fail('No stereo frames were found in this file.'); return;
      }
      fill();
    } else if (data.type === 'error') fail(data.message);
    metrics();
  };
  current.postMessage({type:'open', file, ...settings});
}
function toggle() {
  if (!ready) return;
  if (ended) { load(selected, true); return; }
  playing = !playing;
  diag.stall(false);
  diag.resetCadence();
  nextDue = null;
  waiting = false;
  note(playing ? 'Buffering both eyes…' : 'Paused.');
  metrics();
}
function tick(_time,xr) {
  if (!playing || !ready) return;
  const now = performance.now();
  diag.frame({queue:queue.length,xr});
  if (nextDue === null) {
    const fps = sourceFPS || 30;
    let goal = shown && !waiting ? 1 : Math.ceil((waiting ? REFILL_SECONDS : START_SECONDS) * fps);
    // Don't leave a very slow decoder at the startup screen for minutes.
    // A near-real-time decoder still gets the full preroll.
    const throughput = decodeMS ? 1000 * decoded / decodeMS : fps;
    if (decoded >= BATCH_PAIRS && throughput < fps * 0.7) {
      goal = Math.min(goal, Math.max(2, Math.ceil(throughput * 3)));
    }
    goal = Math.min(goal, capacity);
    if (!done && queue.length < goal) {
      note(`Buffering both eyes… ${queue.length}/${goal} pairs ready`);
      return;
    }
    nextDue = now;
    waiting = false;
    diag.stall(false);
    note(actualShader ? 'Playing original MOV · GPU color conversion' : 'Playing original MOV · CPU color conversion');
  }
  if (now < nextDue) return;
  if (!queue.length) {
    if (done) {
      ended = true;
      playing = false;
      diag.stall(false);
      note('Finished. Compare decode throughput with source cadence, and check buffer stalls.');
      metrics();
    } else if (!waiting) {
      stalls++;
      diag.stall(true);
      nextDue = null;
      waiting = true;
      note('Buffering both eyes…');
      metrics();
    }
    return;
  }
  const current = queue.shift();
  queuedBytes -= pairBytes;
  const step = queue.length ? 1000*(queue[0].time-current.time) : 1000/(sourceFPS || 30);
  // Keep the clock stable without bursting through stale frames in the headset.
  nextDue = Math.max(nextDue+step, now);
  const startDisplay = performance.now();
  try { display(current); } catch (error) { fail(error.message); return; }
  shown++;
  diag.present({costMs:performance.now()-startDisplay,queue:queue.length});
  fill();
  if (shown%8 === 0) metrics();
}
try {
  renderer = createRenderer(canvas);
  for (const view of views) { view.width = 16; view.height = 9; }
  renderer.setStereoFlatSources(...views);
  renderer.onBeforeRender(tick);
  canvas.addEventListener('xrmirrorchange', ({detail}) => {
    if (!detail) return;
    mirror.checked = Boolean(detail.enabled);
    diagMirror = mirror.checked;
    $('viewer')?.classList?.toggle('xr-mirror-active', Boolean(detail.active));
  });
  canvas.addEventListener('xrmirrorerror', ({detail}) => note(detail));
  renderer.setDesktopMirror(mirror.checked);
  renderer.setStereoDesktopEye($('eye').value);
  renderer.onXRPanelState(() => ({mediaId, playing, advancing: playing && nextDue !== null, canPlay: ready, duration: lastTime == null ? 0 : lastTime-firstTime}));
  $('open').onclick = () => $('file').click();
  $('file').onchange = () => {
    const file = $('file').files[0];
    $('file').value = '';
    if (file) load(file);
  };
  size.onchange = threads.onchange = shader.onchange = () => { if (selected) load(selected); };
  mirror.onchange = () => {
    renderer.setDesktopMirror(mirror.checked);
    if (selected) load(selected);
  };
  download.onclick = () => { try { if (diag) downloadPlaybackDiagnostics(diag); } catch { note('Could not save the local diagnostics report. Playback has not been changed.'); } };
  document.addEventListener('visibilitychange', () => diag?.resetCadence());
  $('threads-row').hidden = !isolated;
  multicore.hidden = isolated || !navigator.serviceWorker;
  multicore.onclick = async () => {
    if (selected && !window.confirm('Multicore reloads this page. You will need to select your MOV again. Continue?')) return;
    try {
      multicore.disabled = true;
      note('Enabling multicore for this page…');
      await navigator.serviceWorker.register('./isolate.js');
      await navigator.serviceWorker.ready;
      location.reload();
    } catch {
      multicore.disabled = false;
      note('Could not enable multicore. Single-thread playback is still available.');
    }
  };
  play.onclick = toggle;
  $('reset').onclick = () => renderer.reset();
  $('eye').onchange = e => renderer.setStereoDesktopEye(e.target.value);
  canvas.addEventListener('xrtoggleplay', toggle);
  canvas.addEventListener('xrpanelaction', ({detail}) => { if (detail.action === 'play') toggle(); });
  canvas.addEventListener('xrerror', ({detail}) => note(detail));
  canvas.addEventListener('rendererror', ({detail}) => fail(detail));
  canvas.addEventListener('webglcontextlost', e => {
    e.preventDefault();
    graphicsLost = true;
    $('open').disabled = true;
    fail(CONTEXT_LOST);
  });
  document.addEventListener('keydown', e => {
    if (e.code === 'Space' && (e.target === canvas || e.target === document.body)) {
      e.preventDefault();
      if (!e.repeat) toggle();
    }
  });
  window.addEventListener('pagehide', e => { if (!e.persisted) stopWorker(); });
} catch (error) { $('open').disabled = true; fail(error.message); }
