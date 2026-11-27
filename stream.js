// Mac-powered VR (headset side). The Mac renders both eyes with its full renderer and sends them as H.264
// video; this decodes each frame (WebCodecs, on the headset's video hardware) and shows it on two screens
// floating where the Mac's eyes were when it drew them. Seen from where your eyes are NOW, that re-aims the
// picture to your latest head position (like Quest Link's timewarp), so turning your head stays smooth.
//
// Stability: the stream only replaces the local model while frames keep arriving. If they stop for half a
// second (Wi-Fi drop, Mac busy, app closed) the headset's own copy of the model takes over, and the stream
// reconnects on its own.

const DIST = 3.0;                       // metres: how far away the picture screens float (any distance works for turning)
// Switching between Mac and headset rendering, with hysteresis so it never flickers back and forth:
const GOOD_FPS = 30;                    // Mac frames per second needed...
const GOOD_FOR_MS = 1200;               // ...steadily for this long before the Mac takes over
const LOST_MS = 900;                    // no Mac frame for this long: the headset takes over (the last frame is held until then)
const GIVE_UP_MS = 10000;               // never steady within this long after connecting, or flips back 3 times a minute:
                                        // Mac rendering turns itself off (the menu can turn it on again)

export function createStream({ THREE, renderer, scene, base, report }) {
  const params = new URLSearchParams(location.search);
  const cfg = {
    eyeW: +(params.get('eyew') || 1600), eyeH: +(params.get('eyeh') || 1680),
    fps: +(params.get('fps') || 72), mbps: +(params.get('mbps') || 50),
  };
  const st = {
    enabled: params.get('mac') !== 'off' && localStorage.getItem('macRender') !== 'off',
    ws: null, decoder: null, gotKey: false, poseId: 0, lastFrameAt: 0, connecting: false, retryAt: 0,
    sentAt: new Map(), headers: new Map(), latency: 0, frames: 0, fps: 0, statT: performance.now(), error: '',
    live: false, goodSince: 0, connectedAt: 0, everLive: false, drops: [], recent: [], decodeMs: 0, hw: '?', direct: true,
  };

  // the picture: one texture (left eye | right eye), two screens, each seen by one eye only
  const tex = new THREE.Texture();
  tex.colorSpace = THREE.SRGBColorSpace; tex.flipY = false; tex.generateMipmaps = false;
  tex.minFilter = THREE.LinearFilter; tex.magFilter = THREE.LinearFilter;
  const screens = [0, 1].map((eye) => {
    const g = new THREE.PlaneGeometry(1, 1);
    const uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) { uv.setX(i, uv.getX(i) * 0.5 + eye * 0.5); uv.setY(i, 1 - uv.getY(i)); }   // (video rows run top-down)
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ map: tex, depthTest: false, depthWrite: false, toneMapped: false }));
    m.matrixAutoUpdate = false; m.frustumCulled = false; m.renderOrder = -1000; m.visible = false;
    m.layers.set(eye + 1);                                  // three.js: layer 1 = left eye, 2 = right eye
    scene.add(m);
    return m;
  });
  const tmpM = new THREE.Matrix4(), tmpT = new THREE.Matrix4(), tmpS = new THREE.Matrix4();
  function place(screen, eye) {
    const [l, r, b, t] = eye.f;
    tmpM.fromArray(eye.m);
    tmpT.makeTranslation((l + r) / 2 * DIST, (b + t) / 2 * DIST, -DIST);
    tmpS.makeScale((r - l) * DIST, (t - b) * DIST, 1);
    screen.matrix.copy(tmpM).multiply(tmpT).multiply(tmpS);
    screen.matrixWorld.copy(screen.matrix);
  }

  function send(o) { if (st.ws && st.ws.readyState === 1) st.ws.send(JSON.stringify(o)); }

  // The decoded video goes straight onto the graphics chip (no image conversion, no extra copy): our own WebGL
  // texture, handed to three.js as the screens' picture.
  let glTex = null, texW = 0, texH = 0;
  function uploadDirect(frame) {
    const gl = renderer.getContext();
    const w = frame.displayWidth, h = frame.displayHeight;
    if (!glTex || w !== texW || h !== texH) {
      if (glTex) gl.deleteTexture(glTex);
      glTex = gl.createTexture(); texW = w; texH = h;
      renderer.state.bindTexture(gl.TEXTURE_2D, glTex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.SRGB8_ALPHA8, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const props = renderer.properties.get(tex);
      props.__webglTexture = glTex; props.__webglInit = true; props.__version = tex.version;
    }
    renderer.state.bindTexture(gl.TEXTURE_2D, glTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame);
  }
  function shown(h) {
    if (h) {
      screens.forEach((s, i) => place(s, h.eyes[i]));
      const t0 = st.sentAt.get(h.id);
      if (t0) st.latency = st.latency * 0.9 + (performance.now() - t0) * 0.1;
      for (const k of st.sentAt.keys()) if (k <= h.id) st.sentAt.delete(k);
      send({ t: 'ack', id: h.id });
    }
    const now = performance.now();
    st.lastFrameAt = now; st.frames++; st.hasPicture = true;
    st.recent.push(now);
    while (st.recent.length && st.recent[0] < now - 1000) st.recent.shift();
  }
  function makeDecoder() {
    if (!('VideoDecoder' in window)) { st.error = 'no WebCodecs in this browser'; return null; }
    const d = new VideoDecoder({
      output: (frame) => {
        const h = st.headers.get(frame.timestamp);
        st.headers.delete(frame.timestamp);
        if (h && h.sentAt) st.decodeMs = st.decodeMs * 0.9 + (performance.now() - h.sentAt) * 0.1;
        if (st.direct) {
          try { uploadDirect(frame); frame.close(); shown(h); return; }
          catch (e) { st.direct = false; report('error', 'direct video upload failed, using images: ' + e.message); }
        }
        createImageBitmap(frame, { imageOrientation: 'none', colorSpaceConversion: 'none', premultiplyAlpha: 'none' }).then((bmp) => {
          frame.close();
          const old = tex.image;
          tex.image = bmp; tex.needsUpdate = true;
          if (old && old.close) old.close();
          shown(h);
        }, () => frame.close());
      },
      error: (e) => { st.error = 'decoder: ' + e.message; report('error', st.error); st.gotKey = false; restartDecoder(); },
    });
    const config = { codec: 'avc1.640034', optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' };
    d.configure(config);
    VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration: 'prefer-hardware', codedWidth: cfg.eyeW * 2, codedHeight: cfg.eyeH })
      .then((r) => VideoDecoder.isConfigSupported({ ...config, hardwareAcceleration: 'require-hardware', codedWidth: cfg.eyeW * 2, codedHeight: cfg.eyeH })
        .then((hw) => { st.hw = hw.supported ? 'hardware' : (r.supported ? 'software' : 'unsupported'); report('vr', `video decoding: ${st.hw} at ${cfg.eyeW * 2}x${cfg.eyeH}`); }))
      .catch(() => {});
    return d;
  }
  function restartDecoder() {
    try { if (st.decoder && st.decoder.state !== 'closed') st.decoder.close(); } catch (e) { /* ignore */ }
    st.decoder = makeDecoder();
    send({ t: 'key' });
  }

  function onMessage(ev) {
    if (typeof ev.data === 'string') return;
    const buf = ev.data, dv = new DataView(buf);
    const hl = dv.getUint32(0, true);
    const h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hl)));
    if (!st.gotKey && !h.key) return;                      // wait for a key frame to start from
    if (!st.decoder || st.decoder.state === 'closed') restartDecoder();
    if (!st.decoder) return;
    if (st.decoder.decodeQueueSize > 4) { st.gotKey = false; send({ t: 'key' }); return; }   // falling behind: start again from a key frame
    st.gotKey = true;
    h.sentAt = performance.now();
    st.headers.set(h.id * 1000, h);
    try {
      st.decoder.decode(new EncodedVideoChunk({ type: h.key ? 'key' : 'delta', timestamp: h.id * 1000, data: new Uint8Array(buf, 4 + hl) }));
    } catch (e) { st.error = e.message; st.gotKey = false; send({ t: 'key' }); }
  }

  function connect() {
    if (!st.enabled || st.connecting || (st.ws && st.ws.readyState <= 1) || performance.now() < st.retryAt) return;
    st.connecting = true;
    const url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + base + 'stream';
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      st.connecting = false; st.gotKey = false; st.error = ''; st.connectedAt = performance.now(); st.everLive = false; st.goodSince = 0;
      ws.send(JSON.stringify({ t: 'hello', ...cfg }));
      restartDecoder();
      report('vr', `Mac rendering connected (${cfg.eyeW}x${cfg.eyeH} per eye, ${cfg.mbps} Mbit/s)`);
    };
    ws.onmessage = onMessage;
    ws.onclose = () => { st.connecting = false; st.ws = null; st.retryAt = performance.now() + 3000; };
    ws.onerror = () => { st.connecting = false; };
    st.ws = ws;
  }
  function disconnect() {
    if (st.ws) { st.ws.onclose = null; st.ws.close(); st.ws = null; }
    try { if (st.decoder && st.decoder.state !== 'closed') st.decoder.close(); } catch (e) { /* ignore */ }
    st.decoder = null; st.connecting = false;
    screens.forEach((s) => { s.visible = false; });
  }

  const eyeM = new THREE.Matrix4();
  /** Each XR frame: send where the eyes are (this frame's pose), and say whether the stream is live. */
  function update(xrFrame, rig, extra) {
    if (!st.enabled) { screens.forEach((s) => { s.visible = false; }); return false; }
    connect();
    if (xrFrame && st.ws && st.ws.readyState === 1 && st.ws.bufferedAmount < 16384) {
      const pose = xrFrame.getViewerPose(renderer.xr.getReferenceSpace());
      if (pose && pose.views.length >= 2) {
        rig.updateMatrixWorld();
        const eyes = pose.views.slice(0, 2).map((v) => {
          eyeM.fromArray(v.transform.matrix).premultiply(rig.matrixWorld);
          const p = v.projectionMatrix;
          return { m: Array.from(eyeM.elements, (x) => +x.toFixed(5)),
                   f: [(p[8] - 1) / p[0], (p[8] + 1) / p[0], (p[9] - 1) / p[5], (p[9] + 1) / p[5]].map((x) => +x.toFixed(5)) };
        });
        st.poseId++;
        st.sentAt.set(st.poseId, performance.now());
        send({ t: 'pose', id: st.poseId, eyes, ...extra });
      }
    }
    const now = performance.now();
    if (now - st.statT > 1000) { st.fps = st.frames * 1000 / (now - st.statT); st.frames = 0; st.statT = now; }
    while (st.recent.length && st.recent[0] < now - 1000) st.recent.shift();
    const good = st.recent.length >= GOOD_FPS;
    if (!st.live) {
      st.goodSince = good ? (st.goodSince || now) : 0;
      if (st.goodSince && now - st.goodSince > GOOD_FOR_MS && st.hasPicture) { st.live = true; st.everLive = true; }
      else if (st.ws && st.ws.readyState === 1 && st.connectedAt && !st.everLive && now - st.connectedAt > GIVE_UP_MS) giveUp(`Mac frames too slow (${st.recent.length} per second, ${st.latency.toFixed(0)} ms)`);
    } else if (now - st.lastFrameAt > LOST_MS) {
      st.live = false; st.goodSince = 0;
      st.drops.push(now);
      while (st.drops.length && st.drops[0] < now - 60000) st.drops.shift();
      if (st.drops.length >= 3) giveUp('the stream kept dropping out');
    }
    screens.forEach((s) => { s.visible = st.live; });
    return st.live;
  }

  function giveUp(why) {
    report('vr', 'Mac rendering turned off: ' + why);
    setEnabled(false, true);
    if (onGiveUp) onGiveUp(why);
  }
  let onGiveUp = null;
  function setEnabled(on, auto) {
    st.enabled = on;
    if (!auto) localStorage.setItem('macRender', on ? 'on' : 'off');      // (an automatic switch-off isn't remembered)
    st.live = false; st.goodSince = 0; st.drops = []; st.recent = []; st.hasPicture = false;
    st.connectedAt = 0; st.everLive = false;                         // (a fresh start: give it its full time again)
    if (!on) disconnect();
  }
  const stats = () => `mac ${st.enabled ? (st.ws ? (st.fps ? `${st.fps.toFixed(0)} fps, ${st.latency.toFixed(0)} ms (decode ${st.decodeMs.toFixed(0)} ms, ${st.hw}${st.direct ? ', direct' : ', images'}) ${st.live ? 'LIVE' : 'standby'}` : 'connected') : 'not connected') : 'off'}${st.error ? ' ' + st.error : ''}`;
  return { update, connect, disconnect, setEnabled, stats, get enabled() { return st.enabled; }, set onGiveUp(f) { onGiveUp = f; } };
}
