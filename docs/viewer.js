'use strict';
(() => {
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const offInit = window.__OFFLINE_VIEWER__ || null;
const volunteerId = offInit ? offInit.volunteerId : Math.max(1, Math.min(8, Number(params.get('v')) || 1));
const token = offInit ? offInit.token : (Number(params.get('token')) || 0);
const inParent = window.parent !== window;

function notifyParent(type, extra = {}) {
  if (inParent) window.parent.postMessage({ channel: 'fs4dgsmr-viewer', type, volunteerId, token, ...extra }, '*');
}

function fail(message) {
  notifyParent('error', { message });
  $('loading').classList.remove('hidden');
  $('loading').innerHTML = '<div class="load-card error-card"><div class="load-overline">FS-4DGSMR · 4D LUNG VIEWER</div><h2>Unable to load reconstruction</h2><p></p></div>';
  $('loading').querySelector('p').textContent = message;
}
window.addEventListener('error', e => fail(e.message || 'Viewer script error'));
window.addEventListener('unhandledrejection', e => fail(String(e.reason || 'Unexpected promise error')));

async function fetchGzipBytes(url, onProgress) {
  if (typeof DecompressionStream === 'undefined') {
    throw Error('This browser does not support DecompressionStream. Please use Chrome, Edge, Firefox, or Safari 16.4+.');
  }
  const resp = await fetch(url);
  if (!resp.ok) throw Error(`Failed to fetch ${url} (HTTP ${resp.status})`);
  const total = Number(resp.headers.get('content-length')) || 0;
  let loaded = 0;
  const reader = resp.body.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    if (onProgress && total > 0) onProgress(Math.min(1, loaded / total));
  }
  const blob = new Blob(chunks);
  const raw = new Uint8Array(await blob.arrayBuffer());
  if (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b) {
    const decompressed = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    return new Uint8Array(decompressed);
  }
  return raw;
}

async function decodeGzipBase64(b64) {
  if (typeof DecompressionStream === 'undefined') {
    throw Error('This browser does not support DecompressionStream. Please use Chrome, Edge, Firefox, or Safari 16.4+.');
  }
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const decompressed = await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  return new Uint8Array(decompressed);
}

// The first two poses bracket the default 27 s view. Each remaining pose
// stores an original unsigned byte delta relative to its nearer neighbour.
// Keep this manifest and its content-versioned URLs together for cache reuse.
const case1 = {
  meta: 'v1_meta.json?rev=d30e11a6dfbc',
  mesh: 'v1_mesh.bin.gz?rev=bda6a19b7ffe',
  start: 'v1_start.1cad897206dd.bin.gz',
  motion: 'v1_motion.7ae6b3def924.bin.gz',
  first: [25, 26],
  rest: [24, 23, 27, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]
};

async function asset(name, cache = 'force-cache') {
  const response = await fetch('assets/4d/' + name, { cache });
  if (!response.ok || !response.body) throw Error('Cannot load ' + name + ' (HTTP ' + response.status + ')');
  return response;
}

async function unpack(name, cache) {
  const response = await asset(name, cache);
  // Some servers send .gz with Content-Encoding: gzip, which Fetch already decodes.
  if (/\bgzip\b/i.test(response.headers.get('content-encoding') || '')) return response.body;
  return response.body.pipeThrough(new DecompressionStream('gzip'));
}

async function readPoses(name, order, volumes, onPose, anchor = case1.first[0], cache) {
  const voxels = 160 ** 3;
  const reader = (await unpack(name, cache)).getReader();
  let completed = 0, used = 0, pose;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      let offset = 0;
      while (offset < value.length) {
        if (completed >= order.length) throw Error('Unexpected extra MRI data');
        if (!used) pose = new Uint8Array(voxels);
        const count = Math.min(voxels - used, value.length - offset);
        pose.set(value.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (used !== voxels) continue;
        const index = order[completed];
        if (index < anchor) {
          const next = volumes[index + 1];
          for (let j = 0; j < voxels; j++) pose[j] = next[j] - pose[j];
        } else if (index > anchor) {
          const prev = volumes[index - 1];
          for (let j = 0; j < voxels; j++) pose[j] += prev[j];
        }
        volumes[index] = pose;
        used = 0;
        onPose(++completed / order.length);
      }
    }
    if (used || completed !== order.length) throw Error('Incomplete MRI data');
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function meshViews(data, bytes) {
  const views = {};
  for (const [key, info] of Object.entries(data.meshLayout)) {
    const Type = info.dtype === 'uint32' ? Uint32Array : Float32Array;
    views[key] = new Type(bytes.buffer, bytes.byteOffset + info.offset, info.count);
  }
  return views;
}

async function openCase() {
  const volumes = new Array(case1.first.length + case1.rest.length);
  const [data, mesh] = await Promise.all([
    asset(case1.meta).then(response => response.json()),
    unpack(case1.mesh).then(stream => new Response(stream).arrayBuffer()),
    readPoses(case1.start, case1.first, volumes, f => {
      const fraction = 0.1 + 0.85 * f;
      $('load-fill').style.width = Math.round(fraction * 100) + '%';
      notifyParent('progress', { fraction, label: 'Loading MRI preview…' });
    })
  ]);
  if (data.poseCount !== volumes.length || data.grid.join(',') !== '160,160,160' || data.defaultTime !== 27) {
    throw Error('Unexpected 4D dataset');
  }
  return {data, mesh: meshViews(data, new Uint8Array(mesh)), volumes};
}

async function loadMotion(data, volumes, progress) {
  try {
    await readPoses(case1.motion, case1.rest, volumes, progress);
  } catch (error) {
    // The original forward delta stream remains available to older or interrupted clients.
    console.warn('Retrying with the original MRI data.', error);
    const order = Array.from({length: data.poseCount}, (_, i) => i);
    await readPoses(data.volumesFile, order, volumes, progress, 0, 'default');
  }
}

async function boot() {
  if (offInit || volunteerId !== 1 || typeof DecompressionStream === 'undefined') return loadOriginal();
  notifyParent('progress', { fraction: 0.05, label: 'Loading MRI preview…' });
  let preview;
  try {
    preview = await openCase();
  } catch (error) {
    console.warn('Using the original 4D dataset.', error);
    return loadOriginal();
  }
  const {data, volumes, mesh} = preview;
  const controls = startViewer(data, volumes, mesh, true);
  await loadMotion(data, volumes, controls.progress);
  controls.enablePlayback();
}

async function loadOriginal() {
  const off = window.__OFFLINE_VIEWER__ || null;
  const activeVol = off ? off.volunteerId : volunteerId;
  const activeToken = off ? off.token : token;
  $('header-title').textContent = `Case ${activeVol}`;
  $('load-heading').textContent = `Loading Case ${activeVol}`;
  $('load-status').textContent = off ? 'Reading embedded metadata…' : 'Fetching metadata…';
  notifyParent('progress', { volunteerId: activeVol, token: activeToken, fraction: 0.05, label: 'Loading metadata…' });

  let data, meshBytes, volBytes;
  if (off) {
    data = off.meta;
    $('load-fill').style.width = '18%';
    $('load-status').textContent = 'Decoding 3D lung mesh & motion fields…';
    notifyParent('progress', { volunteerId: activeVol, token: activeToken, fraction: 0.18, label: 'Decoding 3D mesh…' });
    meshBytes = await decodeGzipBase64(off.mesh_b64);
    $('load-fill').style.width = '45%';
    $('load-status').textContent = `Decompressing ${data.poseCount} dynamic MRI volumes…`;
    notifyParent('progress', { volunteerId: activeVol, token: activeToken, fraction: 0.45, label: 'Decompressing volumes…' });
    volBytes = await decodeGzipBase64(off.volumes_b64);
    off.mesh_b64 = null; off.volumes_b64 = null;
  } else {
    const metaResp = await fetch(`assets/4d/v${activeVol}_meta.json`);
    if (!metaResp.ok) throw Error(`Missing Case ${activeVol} metadata (HTTP ${metaResp.status}). Serve over HTTP/HTTPS rather than file://.`);
    data = await metaResp.json();

    $('load-fill').style.width = '12%';
    $('load-status').textContent = 'Loading 3D lung mesh & motion fields…';
    notifyParent('progress', { fraction: 0.12, label: 'Loading 3D lung mesh…' });
    meshBytes = await fetchGzipBytes(`assets/4d/${data.meshFile}`);

    $('load-fill').style.width = '22%';
    $('load-status').textContent = `Downloading dynamic MRI volumes (${(data.volumesBytes / 1e6).toFixed(1)} MB)…`;
    notifyParent('progress', { fraction: 0.22, label: `Downloading ${(data.volumesBytes / 1e6).toFixed(1)} MB…` });
    volBytes = await fetchGzipBytes(`assets/4d/${data.volumesFile}`, f => {
      const p = 0.22 + f * 0.63;
      $('load-fill').style.width = `${(p * 100).toFixed(0)}%`;
      notifyParent('progress', { fraction: p, label: `Downloading ${(f * 100).toFixed(0)}%` });
    });
  }
  $('load-fill').style.width = '88%';
  $('load-status').textContent = `Decoding ${data.poseCount} navigator-sampled volumes…`;
  notifyParent('progress', { volunteerId: activeVol, token: activeToken, fraction: 0.88, label: 'Decoding volumes…' });

  const N = 160, VOX = N * N * N;
  const K = data.poseCount;
  if (volBytes.byteLength !== K * VOX) {
    throw Error(`Volume payload size mismatch: expected ${K * VOX}, got ${volBytes.byteLength}`);
  }
  const volumes = new Array(K);
  for (let i = 0; i < K; i++) {
    const cur = new Uint8Array(volBytes.buffer, i * VOX, VOX);
    if (i > 0) {
      const prev = volumes[i - 1];
      for (let j = 0; j < VOX; j++) cur[j] = (cur[j] + prev[j]) & 255;
    }
    volumes[i] = cur;
  }

  $('load-fill').style.width = '100%';
  startViewer(data, volumes, meshViews(data, meshBytes));
}

function startViewer(data, volumes, mesh, buffering = false) {
  const N = 160;
  const TRAIL_SECONDS = 0.5, TISSUE_WINDOW = 1.6, TISSUE_GAMMA = 1.0;
  const display = data.presentation;
  const scenePanel = $('scene-panel');
  document.documentElement.dataset.theme = display.name;
  document.querySelector('.legend-gradient').style.background = 'linear-gradient(90deg,' + display.palette.join(',') + ')';
  $('opacity').value = display.shellOpacity;

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const initB = clamp(Number(offInit ? offInit.brightness : params.get('b')) || 1, 0.5, 2);
  const initG = clamp(Number(offInit ? offInit.gamma : params.get('g')) || TISSUE_GAMMA, 0.4, 1.8);

  const state = {
    time: data.defaultTime || 27,
    playing: false,
    speed: 1,
    range: (data.defaultRange || [27, 42]).slice(),
    slices: data.defaultSlices.slice(),
    brightness: initB,
    get window() { return TISSUE_WINDOW / this.brightness; },
    gamma: initG,
    crosshair: true,
    surface: true,
    opacity: display.shellOpacity,
    points: true,
    trails: true,
    get trailSeconds() { return TRAIL_SECONDS; },
    planes: { c: false, a: false, s: false },
    yaw: 0.31,
    pitch: 0.12,
    zoom: data.cameraZoom || 1.35,
    pan: [0, 0],
    active: 'c',
  };
  const axes = { c: 1, a: 0, s: 2 };
  const colors = display.planeColors;
  let volumeA = volumes[0], volumeB = volumes[0], blend = 0, keyA = -1, keyB = -1;
  let weights = [0, 0], alpha = 0, nav = 0;
  let dirty = true, viewDirty = true, frameCounter = 0, ready = false;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const canvas3d = $('scene');
  const gl = canvas3d.getContext('webgl2', { antialias: true, alpha: false, preserveDrawingBuffer: true, powerPreference: 'low-power' });
  if (!gl) {
    fail('WebGL 2 is unavailable. Open this page in Chrome, Edge, Firefox, or Safari with WebGL 2 enabled.');
    return;
  }
  function uniform(p, name) { return gl.getUniformLocation(p, name); }
  function program(vs, fs) {
    const p = gl.createProgram();
    for (const [type, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(sh));
      gl.attachShader(p, sh);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(p));
    return p;
  }
  const prefix = '#version 300 es\nprecision highp float;\n';
  const rgbGL = hex => 'vec3(' + [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(6)).join(',') + ')';
  const displacementColorGLSL = 'vec3 displacementColor(float mm){float u=clamp(mm/20.,0.,1.);'
    + display.palette.slice(0, 4).map((c, i) => `if(u<${((i + 1) * 0.2).toFixed(1)})return mix(${rgbGL(c)},${rgbGL(display.palette[i + 1])},(u-${(i * 0.2).toFixed(1)})/.2);`).join('')
    + `return mix(${rgbGL(display.palette[4])},${rgbGL(display.palette[5])},(u-.8)/.2);}`;

  const meshProgram = program(prefix + `
layout(location=0) in vec3 p;layout(location=1) in vec3 n;layout(location=2) in vec3 b1;layout(location=3) in vec3 b2;
uniform mat4 mvp;uniform vec2 w;uniform bool points;uniform float pointScale;
out vec3 normal;out vec3 world;out float magnitude;
void main(){vec3 u=w.x*b1+w.y*b2;world=p+u;normal=n;magnitude=length(u);gl_Position=mvp*vec4(world,1.);gl_PointSize=pointScale;}`,
    prefix + `in vec3 normal;in vec3 world;in float magnitude;uniform float opacity;uniform bool points;out vec4 color;` + displacementColorGLSL + `
void main(){if(points){vec2 q=gl_PointCoord-.5;float r=length(q);if(r>.5)discard;vec3 c=displacementColor(magnitude);color=vec4(c,(1.-smoothstep(.18,.5,r))*.98);return;}
vec3 n=normalize(normal);if(!gl_FrontFacing)n=-n;
float diffuse=max(0.,dot(n,normalize(vec3(-.6,.8,1.2))));
float rim=pow(1.-abs(dot(n,normalize(vec3(.15,.1,1.)))),2.);
vec3 base=mix(vec3(.20,.59,.61),vec3(.80,.70,.52),clamp(magnitude/28.,0.,1.));
vec3 rgb=base*(.42+.67*diffuse)+vec3(.23,.35,.38)*rim;
color=vec4(rgb,opacity*(.7+.3*rim));}`);

  const planeProgram = program(prefix + `layout(location=0) in vec3 p;uniform mat4 mvp;out vec3 coord;
void main(){gl_Position=mvp*vec4(p,1.);coord=vec3((p.x+160.)/320.,(p.z+160.)/320.,(-p.y+160.)/320.)+vec3(.5/160.);}`,
    prefix + `precision highp sampler3D;in vec3 coord;uniform sampler3D volA;uniform sampler3D volB;uniform float mixT;uniform float windowTop;uniform float gamma;out vec4 color;
void main(){float v=mix(texture(volA,coord).r,texture(volB,coord).r,mixT);float shade=pow(clamp(v*2.4/windowTop,0.,1.),gamma);float a=shade<.025?0.:.83;color=vec4(vec3(shade)*vec3(.92,.98,1.),a);}`);

  const lineProgram = program(prefix + `layout(location=0) in vec3 p;uniform mat4 mvp;void main(){gl_Position=mvp*vec4(p,1.);}`,
    prefix + `uniform vec4 tint;out vec4 color;void main(){color=tint;}`);

  const trailProgram = program(prefix + `
layout(location=0) in vec3 p;layout(location=1) in vec2 corner;
layout(location=2) in vec3 b1;layout(location=3) in vec3 b2;
uniform mat4 mvp;uniform highp sampler2D coefficients;
uniform float now;uniform float start;uniform float dt;uniform int nt;
uniform vec2 viewport;uniform float widthPx;
out vec3 vColor;out float vAlpha;out float vEdge;
vec2 weightsAt(float t){float f=clamp(t/dt,0.,float(nt-1));int a=int(floor(f));int b=min(a+1,nt-1);return mix(texelFetch(coefficients,ivec2(a,0),0).rg,texelFetch(coefficients,ivec2(b,0),0).rg,fract(f));}
vec3 displacementAt(float t){vec2 w=weightsAt(t);return w.x*b1+w.y*b2;}
` + displacementColorGLSL + `
void main(){
float span=max(0.,now-start);float t=mix(now,start,corner.x);float age=1.-corner.x;
vec3 displacement=displacementAt(t);vec4 clip=mvp*vec4(p+displacement,1.);
vec4 a=mvp*vec4(p+displacementAt(max(start,t-.035)),1.);
vec4 b=mvp*vec4(p+displacementAt(min(now,t+.035)),1.);
vec2 tangent=(b.xy/b.w-a.xy/a.w)*viewport;
if(length(tangent)<.00001)tangent=vec2(1.,0.);
tangent=normalize(tangent);vec2 perpendicular=vec2(-tangent.y,tangent.x);
float taper=.36+.64*pow(age,.6);
clip.xy+=perpendicular*corner.y*widthPx*.5*taper/viewport*2.*clip.w;
gl_Position=clip;vColor=displacementColor(length(displacement));
vAlpha=span>.00001?(.20+.78*pow(age,.55)):0.;vEdge=corner.y;
}`,
    prefix + `in vec3 vColor;in float vAlpha;in float vEdge;out vec4 color;
void main(){float a=vAlpha*(1.-smoothstep(.68,1.,abs(vEdge)));if(a<.01)discard;color=vec4(vColor,a);}`);

  function attrib(index, array, size = 3, usage = gl.STATIC_DRAW) {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, array, usage);
    gl.enableVertexAttribArray(index);
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, 0, 0);
    return buffer;
  }

  const vao = gl.createVertexArray(); gl.bindVertexArray(vao);
  attrib(0, mesh.v); attrib(1, mesh.n); attrib(2, mesh.b1); attrib(3, mesh.b2);
  const faceCount = mesh.f.length;
  const ebo = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.f, gl.STATIC_DRAW);

  const pointVao = gl.createVertexArray(); gl.bindVertexArray(pointVao);
  const seeds = mesh.seed, seedBasis1 = mesh.seedb1, seedBasis2 = mesh.seedb2;
  attrib(0, seeds); attrib(1, new Float32Array(seeds.length)); attrib(2, seedBasis1); attrib(3, seedBasis2);

  const TRAIL_SEGMENTS = 48;
  const trailVao = gl.createVertexArray(); gl.bindVertexArray(trailVao);
  attrib(0, seeds); gl.vertexAttribDivisor(0, 1);
  attrib(2, seedBasis1); gl.vertexAttribDivisor(2, 1);
  attrib(3, seedBasis2); gl.vertexAttribDivisor(3, 1);
  const ribbon = [];
  for (let i = 0; i < TRAIL_SEGMENTS; i++) {
    const a = i / TRAIL_SEGMENTS, b = (i + 1) / TRAIL_SEGMENTS;
    ribbon.push(a, -1, a, 1, b, -1, b, -1, a, 1, b, 1);
  }
  attrib(1, new Float32Array(ribbon), 2);

  const coefTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, coefTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, data.weights.length, 1, 0, gl.RG, gl.FLOAT, new Float32Array(data.weights.flat()));

  const dynamicVao = gl.createVertexArray(); gl.bindVertexArray(dynamicVao);
  const dynamicBuffer = attrib(0, new Float32Array(18), 3, gl.DYNAMIC_DRAW);
  const lineVao = gl.createVertexArray(); gl.bindVertexArray(lineVao);
  const lineBuffer = attrib(0, new Float32Array(24), 3, gl.DYNAMIC_DRAW);

  const textureA = gl.createTexture(), textureB = gl.createTexture();
  for (const [index, tex] of [[0, textureA], [1, textureB]]) {
    gl.activeTexture(gl.TEXTURE0 + index); gl.bindTexture(gl.TEXTURE_3D, tex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    for (const d of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R]) gl.texParameteri(gl.TEXTURE_3D, d, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R8, N, N, N);
  }

  function multiply(a, b) {
    const r = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let row = 0; row < 4; row++) for (let k = 0; k < 4; k++) r[c * 4 + row] += a[k * 4 + row] * b[c * 4 + k];
    return r;
  }
  function perspective(fov, aspect, near, far) {
    const f = 1 / Math.tan(fov / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  }
  function camera() {
    const cy = Math.cos(state.yaw), sy = Math.sin(state.yaw), cp = Math.cos(state.pitch), sp = Math.sin(state.pitch);
    const rotation = new Float32Array([cy, sp * sy, -cp * sy, 0, 0, cp, sp, 0, sy, -sp * cy, cp * cy, 0, state.pan[0], state.pan[1] + 10, -560 / state.zoom, 1]);
    const c = data.cameraCenter || [0, 0, 0];
    const translation = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -c[0], -c[1], -c[2], 1]);
    return multiply(perspective(0.72, canvas3d.width / Math.max(1, canvas3d.height), 10, 1800), multiply(rotation, translation));
  }
  function sizeCanvas(canvas) {
    const rect = canvas.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.round(rect.width * dpr)), h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; return true; }
    return false;
  }
  function updateVolume() {
    const i = clamp(state.time / data.dt, 0, data.alpha.length - 1), j = Math.min(Math.floor(i), data.alpha.length - 2), t = i - j;
    alpha = lerp(data.alpha[j], data.alpha[j + 1], t);
    nav = lerp(data.nav[j], data.nav[j + 1], t);
    weights = [lerp(data.weights[j][0], data.weights[j + 1][0], t), lerp(data.weights[j][1], data.weights[j + 1][1], t)];
    let a = 0; while (a < data.alphaGrid.length - 2 && data.alphaGrid[a + 1] < alpha) a++;
    const b = a + 1;
    blend = clamp((alpha - data.alphaGrid[a]) / Math.max(1e-7, data.alphaGrid[b] - data.alphaGrid[a]), 0, 1);
    volumeA = volumes[a]; volumeB = volumes[b];
    if (a !== keyA) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_3D, textureA); gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, N, N, N, gl.RED, gl.UNSIGNED_BYTE, volumeA); keyA = a; }
    if (b !== keyB) { gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_3D, textureB); gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, 0, N, N, N, gl.RED, gl.UNSIGNED_BYTE, volumeB); keyB = b; }
  }
  function planeCorners(type) {
    const [d, h, w] = state.slices.map(i => i * 2 - 160), lo = -160, hi = 158;
    if (type === 'c') return [[lo, -lo, h], [hi, -lo, h], [hi, -hi, h], [lo, -hi, h]];
    if (type === 'a') return [[lo, -d, hi], [hi, -d, hi], [hi, -d, lo], [lo, -d, lo]];
    return [[w, -lo, hi], [w, -lo, lo], [w, -hi, lo], [w, -hi, hi]];
  }
  function trailStart() { return Math.max(state.range[0], state.time - state.trailSeconds); }

  function draw3D() {
    sizeCanvas(canvas3d);
    gl.viewport(0, 0, canvas3d.width, canvas3d.height);
    gl.clearColor(...display.clearColor, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const mvp = camera();
    gl.enable(gl.DEPTH_TEST); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.depthMask(true); gl.disable(gl.CULL_FACE);
    for (const type of ['c', 'a', 's']) if (state.planes[type]) {
      const c = planeCorners(type), vertices = new Float32Array([...c[0], ...c[1], ...c[2], ...c[0], ...c[2], ...c[3]]);
      gl.useProgram(planeProgram);
      gl.uniformMatrix4fv(uniform(planeProgram, 'mvp'), false, mvp);
      gl.uniform1i(uniform(planeProgram, 'volA'), 0); gl.uniform1i(uniform(planeProgram, 'volB'), 1);
      gl.uniform1f(uniform(planeProgram, 'mixT'), blend);
      gl.uniform1f(uniform(planeProgram, 'windowTop'), state.window);
      gl.uniform1f(uniform(planeProgram, 'gamma'), state.gamma);
      gl.bindVertexArray(dynamicVao); gl.bindBuffer(gl.ARRAY_BUFFER, dynamicBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    }
    gl.depthMask(false);
    if (state.surface) {
      gl.useProgram(meshProgram);
      gl.uniformMatrix4fv(uniform(meshProgram, 'mvp'), false, mvp);
      gl.uniform2fv(uniform(meshProgram, 'w'), weights);
      gl.uniform1i(uniform(meshProgram, 'points'), 0);
      gl.bindVertexArray(vao); gl.enable(gl.CULL_FACE);
      gl.cullFace(gl.FRONT); gl.uniform1f(uniform(meshProgram, 'opacity'), state.opacity * 0.33); gl.drawElements(gl.TRIANGLES, faceCount, gl.UNSIGNED_INT, 0);
      gl.cullFace(gl.BACK); gl.uniform1f(uniform(meshProgram, 'opacity'), state.opacity); gl.drawElements(gl.TRIANGLES, faceCount, gl.UNSIGNED_INT, 0);
      gl.disable(gl.CULL_FACE);
    }
    if (state.trails && state.time > trailStart()) {
      gl.useProgram(trailProgram);
      gl.uniformMatrix4fv(uniform(trailProgram, 'mvp'), false, mvp);
      gl.uniform1i(uniform(trailProgram, 'coefficients'), 2);
      gl.uniform1f(uniform(trailProgram, 'now'), state.time);
      gl.uniform1f(uniform(trailProgram, 'start'), trailStart());
      gl.uniform1f(uniform(trailProgram, 'dt'), data.dt);
      gl.uniform1i(uniform(trailProgram, 'nt'), data.weights.length);
      gl.uniform2f(uniform(trailProgram, 'viewport'), canvas3d.width, canvas3d.height);
      gl.uniform1f(uniform(trailProgram, 'widthPx'), 2.4 * Math.min(devicePixelRatio || 1, 2));
      gl.bindVertexArray(trailVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, TRAIL_SEGMENTS * 6, seeds.length / 3);
    }
    if (state.points) {
      gl.useProgram(meshProgram);
      gl.uniformMatrix4fv(uniform(meshProgram, 'mvp'), false, mvp);
      gl.uniform2fv(uniform(meshProgram, 'w'), weights);
      gl.uniform1i(uniform(meshProgram, 'points'), 1);
      gl.uniform1f(uniform(meshProgram, 'pointScale'), 2.8 * Math.min(devicePixelRatio || 1, 2));
      gl.bindVertexArray(pointVao);
      gl.drawArrays(gl.POINTS, 0, seeds.length / 3);
    }
    for (const type of ['c', 'a', 's']) if (state.planes[type]) {
      const c = planeCorners(type), lines = new Float32Array([...c[0], ...c[1], ...c[1], ...c[2], ...c[2], ...c[3], ...c[3], ...c[0]]);
      gl.useProgram(lineProgram);
      gl.uniformMatrix4fv(uniform(lineProgram, 'mvp'), false, mvp);
      const rgb = { c: [0.08, 0.55, 0.50], a: [0.71, 0.49, 0.17], s: [0.53, 0.38, 0.69] }[type];
      gl.uniform4fv(uniform(lineProgram, 'tint'), [...rgb, 0.8]);
      gl.bindVertexArray(lineVao); gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, lines, gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.LINES, 0, 8);
    }
    gl.depthMask(true); gl.bindVertexArray(null);
  }

  const slices = {};
  for (const type of ['c', 'a', 's']) {
    const canvas = $('slice-' + type), raw = document.createElement('canvas');
    raw.width = N; raw.height = N;
    slices[type] = { canvas, ctx: canvas.getContext('2d'), raw, rctx: raw.getContext('2d'), image: new ImageData(N, N), rect: [0, 0, 1] };
  }
  function drawSlice(type) {
    const v = slices[type], { canvas, ctx, raw, rctx, image } = v;
    sizeCanvas(canvas);
    const [d, h, w] = state.slices, bytes = image.data;
    const lut = new Uint8Array(256);
    for (let i = 0; i < 256; i++) lut[i] = Math.round(255 * Math.pow(clamp(i / 255 * 2.4 / state.window, 0, 1), state.gamma));
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
      let idx;
      if (type === 'c') idx = (y * N + h) * N + x;
      else if (type === 'a') idx = (d * N + (N - 1 - y)) * N + x;
      else idx = (y * N + (N - 1 - x)) * N + w;
      const val = lut[clamp(Math.round(lerp(volumeA[idx], volumeB[idx], blend)), 0, 255)];
      const o = (y * N + x) * 4;
      bytes[o] = bytes[o + 1] = bytes[o + 2] = val; bytes[o + 3] = 255;
    }
    rctx.putImageData(image, 0, 0);
    ctx.fillStyle = display.canvasBackground;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const size = Math.min(canvas.width, canvas.height), ox = (canvas.width - size) / 2, oy = (canvas.height - size) / 2;
    v.rect = [ox, oy, size];
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(raw, ox, oy, size, size);
    if (state.crosshair) {
      let cx, cy, cxColor, cyColor;
      if (type === 'c') { cx = w; cy = d; cxColor = colors.s; cyColor = colors.a; }
      else if (type === 'a') { cx = w; cy = N - 1 - h; cxColor = colors.s; cyColor = colors.c; }
      else { cx = N - 1 - h; cy = d; cxColor = colors.c; cyColor = colors.a; }
      const xx = ox + (cx + 0.5) / N * size, yy = oy + (cy + 0.5) / N * size;
      const gap = 5 * Math.min(devicePixelRatio || 1, 2);
      ctx.lineWidth = Math.max(1, canvas.width / Math.max(1, canvas.getBoundingClientRect().width)) * 0.75;
      ctx.globalAlpha = 0.8;
      ctx.strokeStyle = cxColor; ctx.beginPath(); ctx.moveTo(xx, oy); ctx.lineTo(xx, yy - gap); ctx.moveTo(xx, yy + gap); ctx.lineTo(xx, oy + size); ctx.stroke();
      ctx.strokeStyle = cyColor; ctx.beginPath(); ctx.moveTo(ox, yy); ctx.lineTo(xx - gap, yy); ctx.moveTo(xx + gap, yy); ctx.lineTo(ox + size, yy); ctx.stroke();
      ctx.globalAlpha = 1;
    }
    const i = state.slices[axes[type]], mm = i * 2 - 160;
    $('value-' + type).textContent = String(i + 1).padStart(3, ' ') + ' / 160';
    $('slider-' + type).value = i;
    $('caption-' + type).textContent = ({ c: 'H', a: 'D', s: 'W' }[type]) + ' = ' + (mm > 0 ? '+' : '') + mm + ' mm';
  }

  let chartRect = [0, 1, 0, 1];
  function drawCurve() {
    const canvas = $('curve'), ctx = canvas.getContext('2d');
    sizeCanvas(canvas);
    const W = canvas.width, H = canvas.height, s = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
    ctx.clearRect(0, 0, W, H);
    const l = 66 * s, r = W - 26 * s, top = 22 * s, bot = H - 28 * s;
    chartRect = [l, r, top, bot];
    const [from, to] = state.range;
    const min = Math.min(...data.nav), max = Math.max(...data.nav);
    const x = t => l + (t - from) / (to - from) * (r - l);
    const y = n => top + (max - n) / Math.max(1e-7, max - min) * (bot - top);
    ctx.font = (13 * s) + 'px -apple-system,BlinkMacSystemFont,sans-serif';
    ctx.textBaseline = 'middle'; ctx.lineWidth = s;
    for (const [val, text] of [[min, 'Inhale'], [(min + max) / 2, ''], [max, 'Exhale']]) {
      const yy = y(val);
      ctx.strokeStyle = display.grid; ctx.beginPath(); ctx.moveTo(l, yy); ctx.lineTo(r, yy); ctx.stroke();
      ctx.fillStyle = display.muted; ctx.textAlign = 'left'; ctx.fillText(text, 5 * s, yy);
    }
    const tick = (to - from) > 60 ? (r - l < 270 * s ? 60 : 30) : 3;
    for (let t = Math.ceil(from / tick) * tick; t <= to; t += tick) {
      const xx = x(t);
      ctx.strokeStyle = display.gridMinor; ctx.beginPath(); ctx.moveTo(xx, top); ctx.lineTo(xx, bot); ctx.stroke();
      ctx.fillStyle = display.muted; ctx.textAlign = 'center'; ctx.fillText(t + ' s', xx, H - 8 * s);
    }
    const begin = Math.max(0, Math.floor(from / data.dt)), end = Math.min(data.nav.length - 1, Math.ceil(to / data.dt));
    ctx.save(); ctx.beginPath(); ctx.rect(l, top - 3 * s, r - l, bot - top + 6 * s); ctx.clip();
    ctx.beginPath(); ctx.moveTo(x(begin * data.dt), bot);
    for (let i = begin; i <= end; i++) ctx.lineTo(x(i * data.dt), y(data.nav[i]));
    ctx.lineTo(x(end * data.dt), bot); ctx.closePath();
    const grad = ctx.createLinearGradient(0, top, 0, bot);
    grad.addColorStop(0, display.curveFillTop); grad.addColorStop(1, display.curveFillBottom);
    ctx.fillStyle = grad; ctx.fill();
    ctx.beginPath();
    for (let i = begin; i <= end; i++) {
      const xx = x(i * data.dt), yy = y(data.nav[i]);
      i === begin ? ctx.moveTo(xx, yy) : ctx.lineTo(xx, yy);
    }
    ctx.strokeStyle = display.curve; ctx.lineWidth = 1.6 * s; ctx.lineJoin = 'round'; ctx.stroke();
    const xx = x(state.time), yy = y(nav);
    ctx.strokeStyle = display.marker; ctx.lineWidth = s; ctx.beginPath(); ctx.moveTo(xx, top); ctx.lineTo(xx, bot); ctx.stroke();
    ctx.fillStyle = display.marker; ctx.beginPath(); ctx.arc(xx, yy, 3.6 * s, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    ctx.fillStyle = display.marker; ctx.textAlign = xx > (l + r) / 2 ? 'right' : 'left'; ctx.textBaseline = 'top';
    ctx.fillText(state.time.toFixed(2) + ' s', clamp(xx + 8 * s, l + 5 * s, r - 5 * s), 0);
  }

  function updateLabels() {
    $('time-big').textContent = state.time.toFixed(2);
    $('scene-time').textContent = state.time.toFixed(2) + ' s';
    $('time-slider').value = state.time;
    const i = clamp(Math.floor(state.time / data.dt), 1, data.nav.length - 2);
    const slope = (data.nav[i + 1] - data.nav[i - 1]) / (2 * data.dt);
    if (!buffering) $('phase-text').textContent = 'Acquisition · ' + (Math.abs(slope) < 0.12 ? 'Turning point' : slope < 0 ? 'Inhaling' : 'Exhaling');
    $('curve-value').textContent = 'NAV ' + nav.toFixed(3);
  }
  function renderAll() { if (!ready) return; updateVolume(); draw3D(); for (const t of ['c', 'a', 's']) drawSlice(t); drawCurve(); updateLabels(); frameCounter++; }
  function setTime(t, pause = false) { if (buffering) return; state.time = clamp(t, ...state.range); if (pause) setPlaying(false); dirty = true; }
  function setPlaying(val) { if (buffering) return; state.playing = val; $('play').textContent = val ? 'Ⅱ Pause' : '▶ Play'; $('play').setAttribute('aria-label', val ? 'Pause' : 'Play'); $('announce').textContent = val ? 'Playing synchronized breathing motion' : 'Playback paused'; }
  function setRange(mode) {
    if (buffering) return;
    state.range = mode === 'full' ? [0, data.duration] : (data.defaultRange || [27, 42]).slice();
    state.time = clamp(state.time, ...state.range);
    document.querySelectorAll('[data-range]').forEach(b => b.setAttribute('aria-pressed', b.dataset.range === mode));
    $('time-slider').min = state.range[0]; $('time-slider').max = state.range[1];
    $('time-start').textContent = state.range[0].toFixed(1) + ' s';
    $('time-end').textContent = state.range[1].toFixed(1) + ' s';
    dirty = true;
  }
  function activate(type) { state.active = type; document.querySelectorAll('.slice-panel').forEach(p => p.classList.toggle('active', p.dataset.plane === type)); }

  for (const type of ['c', 'a', 's']) {
    $('slider-' + type).addEventListener('input', e => { state.slices[axes[type]] = +e.target.value; activate(type); dirty = true; });
    $('plane-' + type).addEventListener('change', e => { state.planes[type] = e.target.checked; viewDirty = true; });
    const canvas = $('slice-' + type);
    canvas.addEventListener('wheel', e => { e.preventDefault(); state.slices[axes[type]] = clamp(state.slices[axes[type]] + Math.sign(e.deltaY) * (e.shiftKey ? 5 : 1), 0, N - 1); activate(type); dirty = true; }, { passive: false });
    let selecting = false;
    const select = e => {
      const el = canvas.getBoundingClientRect(), scale = canvas.width / Math.max(1, el.width), [ox, oy, side] = slices[type].rect;
      const x = (e.clientX - el.left) * scale, y = (e.clientY - el.top) * scale;
      if (x < ox || y < oy || x > ox + side || y > oy + side) return;
      const a = clamp(Math.floor((x - ox) / side * N), 0, N - 1), b = clamp(Math.floor((y - oy) / side * N), 0, N - 1);
      if (type === 'c') { state.slices[2] = a; state.slices[0] = b; }
      else if (type === 'a') { state.slices[2] = a; state.slices[1] = N - 1 - b; }
      else { state.slices[1] = N - 1 - a; state.slices[0] = b; }
      activate(type); dirty = true;
    };
    canvas.addEventListener('pointerdown', e => { selecting = true; canvas.setPointerCapture(e.pointerId); select(e); });
    canvas.addEventListener('pointermove', e => { if (selecting) select(e); });
    canvas.addEventListener('pointerup', () => selecting = false);
    canvas.addEventListener('pointercancel', () => selecting = false);
  }
  document.querySelectorAll('.expand').forEach(b => b.addEventListener('click', () => {
    const panel = b.closest('.slice-panel'), was = panel.classList.contains('expanded');
    document.querySelectorAll('.expanded').forEach(p => p.classList.remove('expanded'));
    panel.classList.toggle('expanded', !was); b.textContent = was ? '⤢' : '×'; dirty = true;
  }));

  let drag = null;
  canvas3d.addEventListener('contextmenu', e => e.preventDefault());
  canvas3d.addEventListener('pointerdown', e => { drag = { x: e.clientX, y: e.clientY, pan: e.button === 2 || e.shiftKey }; canvas3d.setPointerCapture(e.pointerId); });
  canvas3d.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    drag.x = e.clientX; drag.y = e.clientY;
    if (drag.pan) { state.pan[0] += dx / state.zoom * 0.5; state.pan[1] -= dy / state.zoom * 0.5; }
    else { state.yaw += dx * 0.008; state.pitch = clamp(state.pitch + dy * 0.008, -1.35, 1.35); }
    viewDirty = true;
  });
  canvas3d.addEventListener('pointerup', () => drag = null);
  canvas3d.addEventListener('pointercancel', () => drag = null);
  canvas3d.addEventListener('wheel', e => { e.preventDefault(); state.zoom = clamp(state.zoom * Math.exp(-e.deltaY * 0.001), 0.5, 3.8); viewDirty = true; }, { passive: false });

  function setView(type) {
    const v = { front: [0, 0], oblique: [0.31, 0.12], side: [Math.PI / 2, 0] }[type];
    state.yaw = v[0]; state.pitch = v[1];
    document.querySelectorAll('[data-view]').forEach(b => b.setAttribute('aria-pressed', b.dataset.view === type));
    viewDirty = true;
  }
  document.querySelectorAll('[data-view]').forEach(b => b.addEventListener('click', () => setView(b.dataset.view)));
  $('reset-view').addEventListener('click', () => { state.zoom = data.cameraZoom || 1.35; state.pan = [0, 0]; setView('oblique'); });

  function sceneFocused() { return document.fullscreenElement === scenePanel || scenePanel.classList.contains('scene-expanded'); }
  function syncSceneFullscreen() {
    const active = sceneFocused();
    notifyParent('scene-mode', { active });
    $('fullscreen').textContent = active ? '⤡' : '⤢';
    $('fullscreen').setAttribute('aria-pressed', active);
    document.body.classList.toggle('scene-focused', active);
    dirty = true; viewDirty = true;
    requestAnimationFrame(() => { if (ready) renderAll(); });
  }
  $('fullscreen').addEventListener('click', async () => {
    $('fullscreen').blur();
    if (document.fullscreenElement === scenePanel) await document.exitFullscreen().catch(() => {});
    else if (scenePanel.classList.contains('scene-expanded')) scenePanel.classList.remove('scene-expanded');
    else { try { if (!scenePanel.requestFullscreen) throw Error(); await scenePanel.requestFullscreen(); } catch { scenePanel.classList.add('scene-expanded'); } }
    syncSceneFullscreen();
  });
  document.addEventListener('fullscreenchange', syncSceneFullscreen);

  let parentFullscreenActive = false;
  function pageFocused() { return inParent ? parentFullscreenActive : (document.fullscreenElement === document.documentElement || document.body.classList.contains('page-expanded')); }
  function syncPageFullscreen() {
    const active = pageFocused();
    $('page-fullscreen').textContent = active ? 'Exit fullscreen' : 'Fullscreen';
    $('page-fullscreen').setAttribute('aria-pressed', active);
    document.body.classList.toggle('page-focused', active);
    dirty = true; viewDirty = true;
    requestAnimationFrame(() => { if (ready) renderAll(); });
  }
  $('page-fullscreen').addEventListener('click', async () => {
    $('page-fullscreen').blur();
    if (inParent) { notifyParent('toggle-fullscreen'); return; }
    if (document.fullscreenElement === document.documentElement) await document.exitFullscreen().catch(() => {});
    else if (document.body.classList.contains('page-expanded')) document.body.classList.remove('page-expanded');
    else { try { if (!document.documentElement.requestFullscreen) throw Error(); await document.documentElement.requestFullscreen(); } catch { document.body.classList.add('page-expanded'); } }
    syncPageFullscreen();
  });
  window.addEventListener('message', e => {
    if (e.source !== window.parent || !e.data || e.data.channel !== 'fs4dgsmr-viewer') return;
    if (e.data.type === 'page-mode') { parentFullscreenActive = !!e.data.active; syncPageFullscreen(); }
  });
  document.addEventListener('keydown', e => {
    if (e.code === 'Escape' && scenePanel.classList.contains('scene-expanded')) { scenePanel.classList.remove('scene-expanded'); syncSceneFullscreen(); }
    if (e.code === 'Escape' && document.body.classList.contains('page-expanded')) { document.body.classList.remove('page-expanded'); syncPageFullscreen(); }
  });

  for (const [id, key, ev] of [['show-surface', 'surface', 'change'], ['opacity', 'opacity', 'input']]) {
    $(id).addEventListener(ev, e => { state[key] = e.target.type === 'checkbox' ? e.target.checked : +e.target.value; viewDirty = true; });
  }
  $('show-trails').addEventListener('change', e => { state.trails = e.target.checked; viewDirty = true; });
  function syncDisplayControls() {
    $('brightness').value = state.brightness; $('brightness-value').textContent = state.brightness.toFixed(2) + '×';
    $('gamma').value = state.gamma; $('gamma-value').textContent = state.gamma.toFixed(2);
  }
  function setDisplaySettings(b, g) {
    state.brightness = clamp(b, 0.5, 2); state.gamma = clamp(g, 0.4, 1.8);
    syncDisplayControls();
    notifyParent('display-settings', { brightness: state.brightness, gamma: state.gamma });
    dirty = true;
  }
  syncDisplayControls();
  $('brightness').addEventListener('input', e => setDisplaySettings(+e.target.value, state.gamma));
  $('gamma').addEventListener('input', e => setDisplaySettings(state.brightness, +e.target.value));
  $('reset-display').addEventListener('click', () => setDisplaySettings(1, TISSUE_GAMMA));
  $('crosshair').addEventListener('change', e => { state.crosshair = e.target.checked; dirty = true; });
  $('play').addEventListener('click', () => { if (state.time >= state.range[1] && !state.playing) setTime(state.range[0]); setPlaying(!state.playing); });
  $('time-slider').addEventListener('input', e => setTime(+e.target.value, true));
  $('speed').addEventListener('change', e => state.speed = +e.target.value);
  document.querySelectorAll('[data-range]').forEach(b => b.addEventListener('click', () => setRange(b.dataset.range)));

  let scrubbing = false;
  function scrub(e) {
    if (buffering) return;
    const canvas = $('curve'), r = canvas.getBoundingClientRect();
    const xx = (e.clientX - r.left) * canvas.width / Math.max(1, r.width);
    setTime(lerp(state.range[0], state.range[1], clamp((xx - chartRect[0]) / Math.max(1, chartRect[1] - chartRect[0]), 0, 1)), true);
  }
  $('curve').addEventListener('pointerdown', e => { scrubbing = true; $('curve').setPointerCapture(e.pointerId); scrub(e); });
  $('curve').addEventListener('pointermove', e => { if (scrubbing) scrub(e); });
  $('curve').addEventListener('pointerup', () => scrubbing = false);
  $('curve').addEventListener('pointercancel', () => scrubbing = false);

  document.addEventListener('keydown', e => {
    if (document.activeElement && ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON', 'SUMMARY'].includes(document.activeElement.tagName)) return;
    if (e.code === 'Space') { e.preventDefault(); setPlaying(!state.playing); }
    if (e.code === 'Escape') { document.querySelectorAll('.expanded').forEach(p => { p.classList.remove('expanded'); p.querySelector('.expand').textContent = '⤢'; }); dirty = true; }
  });

  $('save-frame').addEventListener('click', () => {
    const wasPlaying = state.playing; setPlaying(false); renderAll();
    const target = document.createElement('canvas'); target.width = 1800; target.height = 1050;
    const ctx = target.getContext('2d');
    ctx.fillStyle = display.canvasBackground; ctx.fillRect(0, 0, 1800, 1050);
    ctx.fillStyle = display.text; ctx.font = '600 28px sans-serif'; ctx.fillText(`FS-4DGSMR · Case ${data.volunteerId}`, 35, 44);
    ctx.font = '16px sans-serif'; ctx.fillStyle = display.curve;
    ctx.fillText(`Finalized FS-4DGSMR · 4-step body display mask · ${state.time.toFixed(2)} s · 2 mm preview`, 35, 74);
    const fit = (src, x, y, w, h) => { const s = Math.min(w / src.width, h / src.height); ctx.drawImage(src, x + (w - src.width * s) / 2, y + (h - src.height * s) / 2, src.width * s, src.height * s); };
    ctx.fillStyle = display.muted; ctx.fillText('3D lung · ' + (state.trails ? `Trail history: ${state.trailSeconds.toFixed(1)} s` : 'Trails off'), 35, 112);
    fit(canvas3d, 25, 130, 410, 435);
    let i = 0;
    for (const [type, name] of [['c', 'Coronal'], ['a', 'Axial'], ['s', 'Sagittal']]) {
      const x = 470 + i * 438, y = 112;
      ctx.fillStyle = colors[type]; ctx.fillText(name + ' · ' + $('caption-' + type).textContent, x, y);
      fit(slices[type].canvas, x, y + 18, 420, 800); i++;
    }
    fit($('curve'), 25, 620, 410, 180);
    ctx.font = '13px sans-serif'; ctx.fillStyle = display.muted;
    ctx.fillText(`4-step body display mask · True-scale motion (1×) · Brightness ${state.brightness.toFixed(2)}× · Gamma ${state.gamma.toFixed(2)}`, 35, 1030);
    target.toBlob(blob => {
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = `FS4DGSMR_Case${data.volunteerId}_${state.time.toFixed(2)}s.png`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      if (wasPlaying) setPlaying(true);
    }, 'image/png');
  });

  function reportHeight() {
    if (inParent && !sceneFocused()) {
      notifyParent('height', { height: Math.ceil(document.querySelector('.shell').getBoundingClientRect().height) });
    }
  }
  new ResizeObserver(reportHeight).observe(document.querySelector('.shell'));
  const dirtyObs = new ResizeObserver(() => { dirty = true; });
  dirtyObs.observe(document.querySelector('.workspace')); dirtyObs.observe(scenePanel); dirtyObs.observe($('curve'));
  for (const v of Object.values(slices)) dirtyObs.observe(v.canvas);

  $('provenance').textContent =
    `${data.sourceRun}. The 3D surface and motion trails show displacement at true scale.\n`
    + `The preview interpolates ${data.poseCount} volumes using the respiratory signal. The original 1 mm images are averaged to 2 mm for display.\n`
    + `The 0.153 s interval is the acquisition time per interleaf. MRI slice planes stay fixed in scanner coordinates.`;

  ready = true;
  renderAll();
  dirty = false; viewDirty = false;
  $('loading').classList.add('hidden');
  // Slicing, 3D rotation and windowing use the exact first frame. Keep
  // time-dependent controls inactive until every pose has been validated.
  const timeControls = [$('play'), $('time-slider'), ...document.querySelectorAll('[data-range]')];
  function progress(fraction) {
    const percent = Math.min(99, Math.round(fraction * 100)) + '%';
    const status = 'Loading 4D · ' + percent;
    $('phase-text').textContent = status;
    $('play').textContent = percent;
    $('play').setAttribute('aria-label', status);
  }
  function enablePlayback() {
    buffering = false;
    for (const control of timeControls) control.disabled = false;
    $('curve').style.removeProperty('pointer-events');
    $('curve').style.removeProperty('cursor');
    $('curve').removeAttribute('aria-disabled');
    updateLabels();
    window.fs4dgsmrViewer = { state, setTime: t => setTime(t, true), setRange, render: renderAll, get frameCounter() { return frameCounter; }, dataInfo: { volunteerId: data.volunteerId, model: data.model, poses: data.poseCount } };
    setPlaying(!reducedMotion);
  }
  if (buffering) {
    for (const control of timeControls) control.disabled = true;
    $('curve').style.pointerEvents = 'none';
    $('curve').style.cursor = 'wait';
    $('curve').setAttribute('aria-disabled', 'true');
    progress(0);
  } else enablePlayback();
  notifyParent('ready', { volunteerId: data.volunteerId, poses: data.poseCount });
  reportHeight();

  let last = performance.now(), lastDraw = 0;
  function loop(now) {
    const elapsed = Math.min((now - last) / 1000, 0.1); last = now;
    if (state.playing && !document.hidden) {
      state.time += elapsed * state.speed;
      if (state.time > state.range[1]) {
        if ($('loop').checked) state.time = state.range[0] + (state.time - state.range[1]) % (state.range[1] - state.range[0]);
        else { state.time = state.range[1]; setPlaying(false); }
      }
      dirty = true;
    }
    if ((dirty || viewDirty) && now - lastDraw > 1000 / 30) {
      if (dirty) renderAll(); else draw3D();
      dirty = false; viewDirty = false; lastDraw = now;
    }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  return { progress, enablePlayback };
}

boot().catch(e => fail(String((e && e.message) || e)));
})();
