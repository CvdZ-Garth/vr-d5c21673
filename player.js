// Archicad VR headset player.
//
// Draws a package the Mac app baked (see HeadsetExport.swift): the building with its lightmap (sun, soft
// shadows, sky light and bounces all baked in), the cloudy sky panorama, lighter photoreal plants and
// grass near you. Nothing is lit live, so it stays at the headset's full frame rate.
//
// Controls (hands only, or controllers):
//   left hand: does nothing (no gestures, so it can't set anything off by accident); menu = a tray at your left hip (press its buttons with your right index finger)
//   controllers: left trigger = jump, left stick = walk, right stick = turn, A = next time of day, B = menu

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { XRHandModelFactory } from 'three/addons/webxr/XRHandModelFactory.js';
import { XRControllerModelFactory } from 'three/addons/webxr/XRControllerModelFactory.js';
import { computeBoundsTree, acceleratedRaycast, MeshBVH } from 'three-mesh-bvh';
import { createCharacter } from './character.js';
import { createHands } from './hands.js';
import { createStream } from './stream.js';
import { createPhaser, HOLD as PHASER_HOLD } from './phaser.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
THREE.Mesh.prototype.raycast = acceleratedRaycast;

const $ = (id) => document.getElementById(id);
// CvdZ colours (dark warm panels in VR, copper accent) and fonts
const C = { night: '#241912', card: '#31231a', panel: '#3a2a1f', line: '#4a3627', cream: '#f0e2d3', muted: '#c3a68b',
            accent: '#885225', copper: '#a56233', ok: '#9fcb92', bad: '#f0a595' };
const HEAD = 'Quicksand, Montserrat, sans-serif', BODY = 'Montserrat, sans-serif';
const logo = new Image(); logo.src = 'logo-mark.png';
const fontsReady = Promise.all([document.fonts.load('700 30px Quicksand'), document.fonts.load('600 24px Montserrat')]).catch(() => {});
const base = location.pathname.endsWith('/') ? location.pathname : location.pathname.replace(/[^/]*$/, '');

// ------------------------------------------------------------------ renderer
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.xr.enabled = true;
renderer.localClippingEnabled = true;                        // (your reflection is clipped to the glass)
renderer.xr.setReferenceSpaceType('local-floor');
renderer.xr.setFoveation(1);
document.body.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8070, 2.2));   // only for the hand / controller models
const rig = new THREE.Group();                       // you: moved by teleport / walking
scene.add(rig);
const camera = new THREE.PerspectiveCamera(75, innerWidth / innerHeight, 0.05, 6000);
camera.position.set(0, 1.65, 0);
rig.add(camera);

const state = {
  meta: null, pkg: '', preset: null, exposure: 1, userExposure: 1, grassOn: true,
  building: [], localObjs: [], live: false, colliders: [], doors: [], doorCells: [], plantCells: [], lightmaps: {}, skies: {}, sunTerms: {}, smallAreas: [], grassCells: [], time: 0,
};

// shared uniforms: every material reads the same time-of-day light
const shared = {
  lightmap: { value: null }, skyMap: { value: null }, lmRange: { value: 8 }, exposure: { value: 1 },
  wb: { value: new THREE.Vector3(1, 1, 1) }, skyE: { value: 1 }, sunDir: { value: new THREE.Vector3(0, 1, 0) },
  sunColor: { value: new THREE.Vector3(3, 3, 3) }, skyAmbient: { value: new THREE.Vector3(0.1, 0.15, 0.3) }, time: { value: 0 },
  probe: { value: 0 },
  // photorealism (each can be switched off from the menu): room reflections, scanned material detail
  probeAtlas: { value: null }, probeGrid: { value: null }, probeBoxes: { value: null },
  probeGridMin: { value: new THREE.Vector4(0, 0, 0, 1) }, probeDims: { value: new THREE.Vector3(1, 1, 1) },
  probeAtlasInfo: { value: new THREE.Vector4(1, 144, 80, 8) }, probeAtlasSize: { value: new THREE.Vector2(144, 80) },
  probeOn: { value: 0 }, detailOn: { value: 1 },
  // sharp sun shadows near you: a shadow map of the area round you (re-drawn when you move away), swapped in for
  // the softer baked sun (sunTerm = the baked N.L x shadow, from the Mac)
  sunShadow: { value: null }, sunShadowMatrix: { value: new THREE.Matrix4() },
  sunShadowInfo: { value: new THREE.Vector4(0, 1 / 4096, 0, 0) }, sunTerm: { value: null },
  // winter: snow lying on what's open to the sky (a depth map of the site seen from straight above says what is)
  winter: { value: 0 }, snowMap: { value: null }, snowMatrix: { value: new THREE.Matrix4() }, snowInfo: { value: new THREE.Vector4(0, 1 / 2048, 0, 0) },
};
// performance: the headset's resolution / foveation, and an automatic quality level. When the frame rate stays
// low the costliest extras are switched off step by step (and back on when it recovers):
//   1: room reflections off, small things and plant detail drawn a little less far
//   2: + scanned material detail and sharp shadows off   3: + grass off, small things / plant detail much nearer
const perf = { scale: 0.85, foveation: 1, detail: 1, level: 0, low: 0, high: 0, auto: localStorage.getItem('perf.auto') !== 'off' };
const PERF_DETAIL = [1, 1, 0.9, 0.8];          // (less scaling down: small things stay longer)
function updatePerf(dt) {
  if (!renderer.xr.isPresenting || !perf.auto || !window.__fps) return;
  const fps = window.__fps;
  perf.low = fps < 60 ? perf.low + dt : 0;
  perf.high = fps >= 69 ? perf.high + dt : 0;
  let next = perf.level;
  if (perf.low > 2 && perf.level < 3) next = perf.level + 1;
  else if (perf.high > 6 && perf.level > 0) next = perf.level - 1;
  if (next !== perf.level) { setPerfLevel(next); report('perf', `quality level ${next} (fps ${fps.toFixed(0)})`); }
}
function setPerfLevel(l) {
  perf.level = l; perf.low = perf.high = 0; perf.detail = PERF_DETAIL[l];
  applyRealism();
}
const realism = { refl: localStorage.getItem('realism.refl') !== 'off', detail: localStorage.getItem('realism.detail') !== 'off',
                  glow: localStorage.getItem('realism.glow') !== 'off', shadow: localStorage.getItem('realism.shadow') !== 'off' };
if (new URLSearchParams(location.search).has('norealism')) { realism.refl = realism.detail = realism.glow = realism.shadow = false; }

// ------------------------------------------------------------------ shaders
const common = /* glsl */`
  vec3 rgbm(vec4 c, float r) { return c.rgb * c.a * r; }
  vec3 aces(vec3 x) { return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0); }
  vec3 toSRGB(vec3 c) { return mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c)); }
  vec2 equirect(vec3 d) { return vec2(atan(d.x, -d.z) / 6.2831853 + 0.5, acos(clamp(d.y, -1.0, 1.0)) / 3.14159265); }
  uniform float probe;           // 1 while measuring brightness for auto exposure: plain linear light
  // grading, as on the Mac (a little more colour, cool shadows / warm highlights, a gentle S-curve), in display space
  vec3 grade(vec3 p) {
    float L = dot(p, vec3(0.2126, 0.7152, 0.0722));
    p = mix(vec3(L), p, 1.06);
    p *= mix(vec3(0.985, 1.0, 1.02), vec3(1.02, 1.0, 0.975), smoothstep(0.25, 0.8, L));
    p = clamp(p, 0.0, 1.0);
    return mix(p, p * p * (3.0 - 2.0 * p), 0.22);
  }
  vec3 finish(vec3 c, float exposure, vec3 wb) { return probe > 0.5 ? c : grade(toSRGB(aces(c * exposure * wb))); }
`;
// the live sun shadow: visibility 0...1 at p, and how much of it to use (fades out at the map's edge)
const shadowGLSL = /* glsl */`
  uniform highp sampler2DShadow sunShadow; uniform mat4 sunShadowMatrix; uniform vec4 sunShadowInfo;
  float liveSun(vec3 p, vec3 ng, out float use) {
    use = 0.0;
    if (sunShadowInfo.x < 0.5) return 1.0;
    vec3 c = (sunShadowMatrix * vec4(p + ng * sunShadowInfo.w, 1.0)).xyz;
    float edge = max(abs(c.x), abs(c.y));
    use = 1.0 - smoothstep(0.82, 0.97, edge);
    if (use <= 0.0) return 1.0;
    c = c * 0.5 + 0.5;
    c.z -= sunShadowInfo.z;
    float t = sunShadowInfo.y;
    // 5 hardware-filtered taps: a soft 2-3 cm edge, like a real sun's penumbra up close
    float v = texture(sunShadow, c) * 0.36;
    v += texture(sunShadow, c + vec3( t * 1.2,  t * 0.4, 0.0)) * 0.16;
    v += texture(sunShadow, c + vec3(-t * 1.2, -t * 0.4, 0.0)) * 0.16;
    v += texture(sunShadow, c + vec3(-t * 0.4,  t * 1.2, 0.0)) * 0.16;
    v += texture(sunShadow, c + vec3( t * 0.4, -t * 1.2, 0.0)) * 0.16;
    return v;
  }
`;

// Winter. skyOpen: 1 where nothing is above p (from the snow map), soft at the edges of roofs and overhangs.
// snowCover: how much snow lies on a surface: up-facing, open to the sky, a little patchy; never on concrete,
// asphalt or paving (class 1: roads, walks, slabs stay clear), and on an aerial-photo map tile (class 2) only on
// the coloured parts of the photo, not its grey roads and parking lots. Glass never gets any (not called there).
const snowGLSL = /* glsl */`
  uniform highp sampler2DShadow snowMap; uniform mat4 snowMatrix; uniform vec4 snowInfo; uniform float winter;
  float snHash(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
  float snNoise(vec2 p) {
    vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(snHash(i), snHash(i + vec2(1.0, 0.0)), f.x), mix(snHash(i + vec2(0.0, 1.0)), snHash(i + vec2(1.0, 1.0)), f.x), f.y);
  }
  float skyOpen(vec3 p) {
    if (snowInfo.x < 0.5) return 1.0;
    vec3 c = (snowMatrix * vec4(p, 1.0)).xyz;
    if (max(abs(c.x), abs(c.y)) > 0.995) return 1.0;                      // beyond the mapped site: open ground
    c = c * 0.5 + 0.5; c.z -= snowInfo.z;
    float t = snowInfo.y;
    return texture(snowMap, c) * 0.4 + (texture(snowMap, c + vec3(t, 0.0, 0.0)) + texture(snowMap, c - vec3(t, 0.0, 0.0))
         + texture(snowMap, c + vec3(0.0, t, 0.0)) + texture(snowMap, c - vec3(0.0, t, 0.0))) * 0.15;
  }
  float snowCover(vec3 p, vec3 ng, float cls, vec3 alb) {
    if (winter < 0.5 || (cls > 0.5 && cls < 1.5)) return 0.0;
    float up = smoothstep(0.35, 0.75, ng.y);
    if (up <= 0.0) return 0.0;
    float open = skyOpen(p + ng * snowInfo.w + vec3(0.0, 0.04, 0.0));
    float nz = snNoise(p.xz * 1.7) * 0.6 + snNoise(p.xz * 7.0) * 0.4;
    float s = smoothstep(0.3, 0.62, open * up + (nz - 0.5) * 0.4);
    if (cls > 1.5) {
      float mx = max(alb.r, max(alb.g, alb.b)), mn = min(alb.r, min(alb.g, alb.b));
      float sat = (mx - mn) / max(mx, 1e-3);
      s *= 1.0 - (1.0 - smoothstep(0.1, 0.2, sat)) * smoothstep(0.03, 0.08, mx);
    }
    return s;
  }
  vec3 snowColour(vec3 p) { return vec3(0.80, 0.83, 0.88) * (0.94 + 0.06 * snNoise(p.xz * 3.0)); }
`;

// The universal material's table and image stacks (from the package's scene.glb, asset.extras.stacks)
const stackUniforms = {
  matTable: { value: null }, colorArr: { value: null }, reliefArr: { value: null }, detailArr: { value: null },
  stackOn: { value: new THREE.Vector3(0, 0, 0) },
};
function emptyArray() { const t = new THREE.DataArrayTexture(new Uint8Array(4), 1, 1, 1); t.needsUpdate = true; return t; }
stackUniforms.colorArr.value = emptyArray(); stackUniforms.reliefArr.value = emptyArray(); stackUniforms.detailArr.value = emptyArray();
function setupStacks(st) {
  stackUniforms.stackOn.value.set(0, 0, 0);
  for (const k of ['colorArr', 'reliefArr', 'detailArr']) { const t = stackUniforms[k].value; if (t && t.image && t.image.width > 1) t.dispose(); stackUniforms[k].value = emptyArray(); }
  if (!st) return;
  const tt = new THREE.DataTexture(new Float32Array(st.table), 6, st.materials, THREE.RGBAFormat, THREE.FloatType);
  tt.needsUpdate = true;
  stackUniforms.matTable.value = tt;
  const load = async (files, n, layers, srgb, key, slot) => {
    if (!layers) return;
    const data = new Uint8Array(n * n * 4 * layers);
    let at = 0;
    for (const f of files) {
      const blob = await (await fetch(state.pkg + f)).blob();
      const bmp = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      const cv = new OffscreenCanvas(bmp.width, bmp.height), cx = cv.getContext('2d', { willReadFrequently: true });
      cx.drawImage(bmp, 0, 0);
      const px = cx.getImageData(0, 0, bmp.width, bmp.height).data;
      data.set(px, at); at += px.length;
      bmp.close();
    }
    const t = new THREE.DataArrayTexture(data, n, n, layers);
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true; t.anisotropy = 4;
    t.needsUpdate = true;
    t.onUpdate = () => { t.image.data = null; };          // (uploaded: free the copy in memory)
    stackUniforms[key].value = t;
    stackUniforms.stackOn.value.setComponent(slot, 1);
  };
  load(st.color, st.size, st.colorLayers, true, 'colorArr', 0).catch((e) => report('error', 'colour stack: ' + e.message));
  load(st.relief, st.size, st.reliefLayers, false, 'reliefArr', 1).catch((e) => report('error', 'relief stack: ' + e.message));
  load(st.detail, st.detailSize, st.detailLayers, false, 'detailArr', 2).catch((e) => report('error', 'scan stack: ' + e.message));
}
function buildingMaterial(m) {
  const avr = m.userData.avr || {};
  const flags = avr.flags || 0;
  const uvx = avr.uv || [1, 1, 0];
  const glass = !!avr.glass || m.transparent;
  const dt = avr.detail && !glass ? avr.detail : null;      // real materials: a scanned surface layered on
  const uber = !!avr.universal;                              // the universal material: every surface's settings in a table
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...shared, ...stackUniforms,
      map: { value: m.map || null }, normalMap: { value: m.normalMap || null },
      baseColor: { value: new THREE.Vector4(m.color.r, m.color.g, m.color.b, m.opacity) },
      uvX: { value: new THREE.Vector3(uvx[0], uvx[1], uvx[2]) },
      pbr: { value: new THREE.Vector4(m.roughness ?? 0.8, m.metalness ?? 0, m.normalScale ? m.normalScale.x : 0, avr.specular ?? 0.5) },
      emissive: { value: new THREE.Vector3(...(avr.emissive || [0, 0, 0])) },
      alphaCut: { value: m.alphaTest || 0 },
      detailMap: { value: dt ? detailTexture(dt.image) : null },
      detail: { value: new THREE.Vector4(0, dt ? dt.normal : 0, dt ? dt.albedo : 0, dt ? dt.rough : 0) },   // (x set once the image arrives)
      detail2: { value: new THREE.Vector4(dt ? dt.avgRough : 0.5, 0, 0, 0) },
      snowCls: { value: avr.snow || 0 },
    },
    defines: { HAS_MAP: m.map ? 1 : 0, HAS_NORMAL: m.normalMap ? 1 : 0, GLASS: glass ? 1 : 0, MASK: m.alphaTest > 0 ? 1 : 0, DETAIL: dt ? 1 : 0,
               VCOLOR: avr.vertexColor ? 1 : 0, UBER: uber ? 1 : 0 },
    vertexShader: /* glsl */`
      attribute vec2 uv1;
      varying vec3 vWorld; varying vec3 vNormal; varying vec2 vUv; varying vec2 vLm;
      #if UBER
        attribute float _matid; flat varying float vMat;
      #endif
      #if VCOLOR
        attribute vec4 color; varying vec3 vColor;      // plain surfaces drawn together: each keeps its colour here
      #endif
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz; vNormal = normalize(mat3(modelMatrix) * normal); vUv = uv; vLm = uv1;
        #if VCOLOR
          vColor = color.rgb;
        #endif
        #if UBER
          vMat = _matid;
        #endif
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */`
      ${common}
      uniform sampler2D map, normalMap, lightmap, skyMap, detailMap, probeAtlas, probeBoxes, sunTerm;
      uniform highp sampler3D probeGrid; uniform vec3 sunColor;
      ${shadowGLSL}
      ${snowGLSL}
      uniform vec4 probeGridMin, probeAtlasInfo; uniform vec3 wb, skyAmbient, sunDir, probeDims;
      uniform vec2 probeAtlasSize; uniform float lmRange, exposure, skyE, probeOn, detailOn;
      #if UBER
        // this surface's row of the table: colour; roughness, metal, relief, specular; texture scale + rotation and
        // image layer; relief layer, cut-out, scan layer; scan settings; scan roughness + glow
        uniform highp sampler2D matTable; uniform mediump sampler2DArray colorArr, reliefArr, detailArr; uniform vec3 stackOn;
        flat varying float vMat;
        vec4 baseColor, pbr, detail, detail2; vec3 uvX, emissive; float alphaCut, texL, relL, detL, snowCls;
        void loadSurface() {
          int i = int(vMat + 0.5);
          baseColor = texelFetch(matTable, ivec2(0, i), 0); pbr = texelFetch(matTable, ivec2(1, i), 0);
          vec4 r2 = texelFetch(matTable, ivec2(2, i), 0), r3 = texelFetch(matTable, ivec2(3, i), 0), r5 = texelFetch(matTable, ivec2(5, i), 0);
          uvX = r2.xyz; texL = stackOn.x > 0.5 ? r2.w : -1.0;
          relL = stackOn.y > 0.5 ? r3.x : -1.0; alphaCut = r3.y; detL = stackOn.z > 0.5 ? r3.z : -1.0; snowCls = r3.w;
          detail = detL >= 0.0 ? texelFetch(matTable, ivec2(4, i), 0) : vec4(0.0);
          if (relL < 0.0) pbr.z = 0.0;
          detail2 = vec4(r5.x, 0.0, 0.0, 0.0); emissive = r5.yzw;
        }
        #define DSAMP(p) texture(detailArr, vec3(p, detL))
      #else
        uniform vec4 baseColor, pbr, detail, detail2; uniform vec3 uvX, emissive; uniform float alphaCut, snowCls;
        #define DSAMP(p) texture2D(detailMap, p)
      #endif
      varying vec3 vWorld; varying vec3 vNormal; varying vec2 vUv; varying vec2 vLm;
      #if VCOLOR
        varying vec3 vColor;
      #endif
      // room reflections: the capture whose room this point is in, looked up in a 1 m grid, "box projected" so
      // the reflection lines up with that room's walls; blurrier for rough surfaces
      bool probeRefl(vec3 p, vec3 r, float rough, out vec3 outc) {
        outc = vec3(0.0);
        if (probeOn < 0.5) return false;
        vec3 g = floor((p - probeGridMin.xyz) / probeGridMin.w);
        if (any(lessThan(g, vec3(0.0))) || any(greaterThanEqual(g, probeDims))) return false;
        float id = texture(probeGrid, (g + 0.5) / probeDims).r;
        if (id < 0.5) return false;
        int i = int(id + 0.5) - 1;
        vec3 pp = texelFetch(probeBoxes, ivec2(0, i), 0).xyz, bmin = texelFetch(probeBoxes, ivec2(1, i), 0).xyz, bmax = texelFetch(probeBoxes, ivec2(2, i), 0).xyz;
        vec3 rr = mix(r, vec3(1e-5), vec3(lessThan(abs(r), vec3(1e-5))));
        vec3 tf = max((bmax - p) / rr, (bmin - p) / rr);
        float t = max(0.0, min(min(tf.x, tf.y), tf.z));
        vec3 d = normalize(mix(p + r * t - pp, r, rough * rough));
        vec2 e = equirect(d);
        vec2 tile = probeAtlasInfo.yz; float pad = probeAtlasInfo.w;
        vec2 cell = vec2(mod(float(i), probeAtlasInfo.x), floor(float(i) / probeAtlasInfo.x));
        vec2 uv = (cell * tile + pad + e * (tile - 2.0 * pad)) / probeAtlasSize;
        outc = rgbm(textureLod(probeAtlas, uv, rough * 3.0), lmRange);
        return true;
      }
      vec3 perturb(vec3 n, vec3 p, vec2 uv, vec3 tn) {
        vec3 dp1 = dFdx(p), dp2 = dFdy(p); vec2 du1 = dFdx(uv), du2 = dFdy(uv);
        vec3 dp2perp = cross(dp2, n), dp1perp = cross(n, dp1);
        vec3 t = dp2perp * du1.x + dp1perp * du2.x, b = dp2perp * du1.y + dp1perp * du2.y;
        float im = inversesqrt(max(dot(t, t), dot(b, b)) + 1e-20);
        return normalize(mat3(t * im, b * im, n) * tn);
      }
      void main() {
        #if UBER
          loadSurface();
        #endif
        #if UBER && !GLASS
          {
            // Finishes indoors (indoors = something above it, from the same top-down map as the snow): ceilings
            // (anything facing down) matte in Archicad's colour; walls white semi-gloss paint; floors (slabs and
            // stairs facing up) gloss with Archicad's colour and texture. Everything else as Archicad has it.
            float role = floor(snowCls / 4.0 + 0.01);
            snowCls -= role * 4.0;
            vec3 ngF = normalize(vNormal); if (!gl_FrontFacing) ngF = -ngF;
            if (ngF.y < -0.7) pbr = vec4(0.95, 0.0, 0.0, 0.2);
            else if (role > 0.5 && role < 1.5 && abs(ngF.y) < 0.35 && skyOpen(vWorld + ngF * 0.6 + vec3(0.0, 0.3, 0.0)) < 0.5) {
              pbr = vec4(0.32, 0.0, 0.0, 0.5); texL = -1.0; baseColor.rgb = vec3(0.86, 0.86, 0.85);
            }
            else if (role > 1.5 && ngF.y > 0.7 && skyOpen(vWorld + vec3(0.0, 0.06, 0.0)) < 0.5) pbr = vec4(0.12, 0.0, 0.0, 0.55);
          }
        #endif
        vec2 s = vUv * uvX.xy; float c = cos(uvX.z), sn = sin(uvX.z);
        vec2 uv = vec2(c * s.x + sn * s.y, -sn * s.x + c * s.y);
        vec4 albedo = baseColor;
        #if VCOLOR
          albedo.rgb *= vColor;
        #endif
        #if HAS_MAP
          albedo *= texture2D(map, uv);
        #endif
        #if UBER
          if (texL >= 0.0) albedo *= texture(colorArr, vec3(uv, texL));
        #endif
        #if MASK
          if (albedo.a < alphaCut) discard;
        #endif
        vec3 n = normalize(vNormal); if (!gl_FrontFacing) n = -n;
        vec3 v = normalize(cameraPosition - vWorld);
        #if HAS_NORMAL
          if (pbr.z > 0.0) { vec3 tn = texture2D(normalMap, uv).xyz * 2.0 - 1.0; tn.xy *= pbr.z; n = perturb(n, vWorld, uv, normalize(tn)); }
        #endif
        #if UBER
          if (pbr.z > 0.0) { vec3 tn = texture(reliefArr, vec3(uv, relL)).xyz * 2.0 - 1.0; tn.xy *= pbr.z; n = perturb(n, vWorld, uv, normalize(tn)); }
        #endif
        float roughD = 0.0, shade = 1.0;
        #if DETAIL || UBER
          if (detailOn > 0.5 && detail.x > 0.0) {
            // the scan projected from three directions in real-world metres (works on any surface)
            vec3 ng = normalize(vNormal);
            vec3 tw = pow(abs(ng), vec3(4.0)); tw /= (tw.x + tw.y + tw.z);
            vec3 wp = vWorld * detail.x;
            vec4 dx = DSAMP(wp.zy), dy = DSAMP(wp.xz), dz = DSAMP(wp.xy);
            vec4 dd = dx * tw.x + dy * tw.y + dz * tw.z;
            vec2 nx = dx.xy * 2.0 - 1.0, ny = dy.xy * 2.0 - 1.0, nz = dz.xy * 2.0 - 1.0;
            vec3 dn = vec3(0.0, nx.y, nx.x) * tw.x + vec3(ny.x, 0.0, ny.y) * tw.y + vec3(nz.x, nz.y, 0.0) * tw.z;
            vec3 n0 = n;
            n = normalize(n + dn * detail.y);
            albedo.rgb *= mix(1.0, dd.a * 2.0, detail.z);                    // tone variation round the surface's own colour
            roughD = (dd.b - detail2.x) * detail.w;                           // shine varies across the surface
            shade = clamp(1.0 + dot(n - n0, normalize(mix(vec3(0.0, 1.0, 0.0), sunDir, 0.5))) * 0.9, 0.7, 1.3);   // relief catches the light
          }
        #endif
        float snowS = 0.0;
        #if !GLASS
          {
            vec3 ng = normalize(vNormal); if (!gl_FrontFacing) ng = -ng;
            snowS = snowCover(vWorld, ng, snowCls, albedo.rgb);
            if (snowS > 0.0) {                                                // smooth snow hides the surface's own relief
              albedo.rgb = mix(albedo.rgb, snowColour(vWorld), snowS);
              n = normalize(mix(n, ng, snowS)); shade = mix(shade, 1.0, snowS); roughD *= 1.0 - snowS;
            }
          }
        #endif
        float rough = mix(clamp(pbr.x + roughD, 0.03, 1.0), 0.75, snowS), metal = pbr.y * (1.0 - snowS);
        vec3 E = (vLm.x >= 0.0 ? rgbm(texture2D(lightmap, vLm), lmRange) : skyAmbient * 3.14159) * shade;
        #if !GLASS
          if (vLm.x >= 0.0) {
            // near you: take the baked (soft, ~25 cm) sun out and put the sun back with a sharp live shadow, on the
            // surface's own bumps (normal map / scanned detail) rather than the flat face
            vec3 ng = normalize(vNormal); if (!gl_FrontFacing) ng = -ng;
            float use; float vis = liveSun(vWorld, ng, use);
            if (use > 0.0) {
              float baked = texture2D(sunTerm, vLm).r;
              // half the surface's bumps (the full normal map made mortar and crevices speckle black in the sun)
              float ndl = max(dot(normalize(mix(ng, n, 0.5)), sunDir), 0.0) * smoothstep(-0.05, 0.1, dot(ng, sunDir));
              E = max(E + sunColor * (ndl * vis - baked) * use, E * 0.08);
            }
          }
        #endif
        float nv = clamp(abs(dot(n, v)), 0.0, 1.0);
        float spec = mix(pbr.w, 0.5, snowS);
        vec3 f0 = mix(vec3(0.16 * spec * spec), albedo.rgb, metal);
        vec3 fr = f0 + (max(vec3(1.0 - rough), f0) - f0) * pow(1.0 - nv, 5.0);
        vec3 color = albedo.rgb * E / 3.14159 * (1.0 - metal) * (1.0 - fr);
        float skyVis = clamp(dot(E, vec3(0.3, 0.6, 0.1)) / max(skyE, 1e-4), 0.0, 1.0);
        vec3 r = reflect(-v, n);
        vec3 sky = rgbm(textureLod(skyMap, equirect(r), rough * 7.0), lmRange);
        vec3 room;
        bool inRoom = probeRefl(vWorld, r, rough, room);
        vec3 refl = inRoom ? mix(room, E / 3.14159, rough * rough * 0.5)
                           : mix(E / 3.14159, mix(sky, E / 3.14159, rough * rough), skyVis * skyVis);
        color += refl * fr * (1.0 - rough * 0.7) * (inRoom ? 1.0 : mix(0.35, 1.0, skyVis));
        color += emissive * 4.0;
        #if !GLASS
          if (snowS > 0.5 && vLm.x >= 0.0) {                                  // the odd crystal glinting in the sun, close up
            float g = step(0.996, snHash(floor(vWorld.xz * 80.0) + floor(vWorld.y * 80.0)));
            float near = 1.0 - smoothstep(3.0, 8.0, length(cameraPosition - vWorld));
            color += sunColor * g * near * texture2D(sunTerm, vLm).r * 0.35 * pow(max(dot(reflect(-v, n), sunDir), 0.0), 3.0);
          }
        #endif
        float alpha = 1.0;
        #if GLASS
          {
            // a thin pane: Fresnel for glass (n = 1.5) through both faces, sharp reflection, tinted transmission
            float F = 0.04 + 0.96 * pow(1.0 - nv, 5.0);
            F = F + (1.0 - F) * F * (1.0 - F) / (1.0 - F * F + 1e-4);          // the back face reflects too
            vec3 envSharp = inRoom ? room : mix(E / 3.14159, sky, skyVis);
            float use; float vis = liveSun(vWorld, n, use);
            vis = mix(1.0, vis, use);
            float glint = pow(max(dot(r, sunDir), 0.0), 900.0) * 60.0 * vis * smoothstep(0.0, 0.05, sunDir.y);
            vec3 reflc = envSharp * F + sunColor * glint * F;
            vec3 tint = clamp(albedo.rgb / max(max(albedo.r, albedo.g), max(albedo.b, 1e-3)), 0.0, 1.0);
            float T = (1.0 - F) * mix(0.9, 0.78, 1.0 - nv);                   // less light through at an angle
            // premultiplied: the glass adds its reflection, and lets T of what's behind through
            color = reflc + (1.0 - T) * 0.04 * tint * E / 3.14159;            // (a touch of the pane's own colour)
            alpha = 1.0 - T * mix(1.0, dot(tint, vec3(0.333)), 0.35);
            gl_FragColor = vec4(probe > 0.5 ? color : finish(color, exposure, wb), alpha);
            return;
          }
        #endif
        gl_FragColor = vec4(finish(color, exposure, wb), alpha);
      }`,
    side: THREE.DoubleSide, transparent: glass, depthWrite: !glass,
  });
  if (glass) { mat.blending = THREE.CustomBlending; mat.blendSrc = THREE.OneFactor; mat.blendDst = THREE.OneMinusSrcAlphaFactor;
               mat.blendSrcAlpha = THREE.OneFactor; mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor; }
  mat.extensions = { derivatives: true };
  if (dt) {                                                  // switch the detail on once its image has loaded
    const tex = mat.uniforms.detailMap.value, on = () => { mat.uniforms.detail.value.x = 1 / dt.tile; };
    if (tex.userData.ready) on(); else { const iv = setInterval(() => { if (tex.userData.ready) { on(); clearInterval(iv); } }, 200); }
  }
  return mat;
}

function plantMaterial(m, foliage) {
  return new THREE.ShaderMaterial({
    uniforms: { ...shared, map: { value: m.map || null }, baseColor: { value: new THREE.Vector4(m.color.r, m.color.g, m.color.b, 1) } },
    defines: { HAS_MAP: m.map ? 1 : 0, FOLIAGE: foliage ? 1 : 0 },
    // (wind: the plant leans and sways from its base, more the higher up, each one out of step with the next;
    // leaves flutter a little on top. Plants under a roof - indoors - stay still.)
    vertexShader: /* glsl */`
      uniform float time;
      ${snowGLSL}
      varying vec3 vNormal; varying vec2 vUv; varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0);
        vec3 root = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
        float h = max(w.y - root.y, 0.0);
        float outside = skyOpen(root + vec3(0.0, 1.6, 0.0));
        if (outside > 0.05) {
          float ph = root.x * 0.37 + root.z * 0.23;
          float gust = 0.55 + 0.45 * sin(time * 0.23 + ph * 0.1);           // the wind rises and eases
          float g = (sin(time * 1.05 + ph) * 0.6 + sin(time * 2.3 + ph * 1.7) * 0.25 + 0.35) * gust;
          float k = 0.018 * h * smoothstep(0.2, 2.5, h) * outside;
          vec2 wind = vec2(0.8, 0.6);
          w.xz += wind * g * k + vec2(-wind.y, wind.x) * sin(time * 1.6 + ph * 2.1) * k * 0.3;
          w.y -= g * g * k * k * 0.5;
          #if FOLIAGE
            float fl = sin(time * 6.0 + dot(w.xyz, vec3(3.1, 2.3, 2.7))) * 0.006 * smoothstep(0.5, 2.0, h) * outside * gust;
            w.xyz += vec3(fl, fl * 0.6, -fl);
          #endif
        }
        vWorld = w.xyz; vNormal = normalize(mat3(modelMatrix * instanceMatrix) * normal); vUv = uv;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */`
      ${common}
      uniform sampler2D map; uniform vec4 baseColor; uniform vec3 sunDir, sunColor, skyAmbient, wb; uniform float exposure;
      varying vec3 vNormal; varying vec2 vUv; varying vec3 vWorld;
      ${shadowGLSL}
      ${snowGLSL}
      void main() {
        vec4 a = baseColor;
        #if HAS_MAP
          a *= texture2D(map, vUv);
        #endif
        #if FOLIAGE
          if (a.a < 0.5) discard;
        #endif
        vec3 n = normalize(vNormal); if (!gl_FrontFacing) n = -n;
        vec3 v = normalize(cameraPosition - vWorld);
        a.rgb = mix(a.rgb, snowColour(vWorld), snowCover(vWorld, n, 0.0, a.rgb) * 0.75);     // snow on the tops of leaves and branches
        float ndl = dot(n, sunDir);
        float use; float vis = liveSun(vWorld, n * 2.0, use);
        vis = mix(1.0, vis, use * 0.85);                                     // (leaves let some light through)
        vec3 E = sunColor * max(ndl, 0.0) * 0.75 * vis + skyAmbient * 3.14159 * (0.6 + 0.4 * n.y);
        #if FOLIAGE
          E += sunColor * a.rgb * 1.6 * max(-ndl, 0.0) * (0.5 + 0.5 * pow(max(dot(-v, sunDir), 0.0), 4.0)) * vis;
        #endif
        gl_FragColor = vec4(finish(a.rgb * E / 3.14159, exposure, wb), 1.0);
      }`,
    side: THREE.DoubleSide, alphaToCoverage: foliage,
  });
}

const grassMaterial = new THREE.ShaderMaterial({
  uniforms: { ...shared, grassColor: { value: new THREE.Vector3(0.1, 0.2, 0.05) } },
  vertexShader: /* glsl */`
    attribute vec4 root; attribute vec4 shape; attribute vec2 lmuv;
    uniform float time;
    varying float vT; varying float vVar; varying vec2 vLm; varying vec3 vWorld;
    void main() {
      int vid = gl_VertexID;
      int level = min(vid / 2, 3);
      float t = float(level) / 3.0;
      float side = vid == 6 ? 0.0 : (vid % 2 == 1 ? 0.5 : -0.5);
      float a = shape.x;
      vec3 across = vec3(cos(a), 0.0, sin(a)), facing = vec3(-sin(a), 0.0, cos(a));
      float gust = sin(time * 1.7 + root.x * 0.35 + root.z * 0.27) * 0.6 + sin(time * 3.1 + root.x * 1.3) * 0.25;
      float lean = (shape.y + gust * 0.35) * t * t;
      float h = root.w * 1.15;
      vec3 p = root.xyz + vec3(0.0, h * t * (1.0 - 0.25 * abs(lean)), 0.0) + facing * lean * h + across * side * shape.z * 1.4 * (1.0 - t * 0.85);
      vT = t; vVar = shape.w; vLm = lmuv; vWorld = p;
      gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
    }`,
  fragmentShader: /* glsl */`
    ${common}
    uniform sampler2D lightmap, sunTerm; uniform float lmRange, exposure; uniform vec3 wb, grassColor, skyAmbient, sunDir, sunColor;
    varying float vT; varying float vVar; varying vec2 vLm; varying vec3 vWorld;
    ${shadowGLSL}
    void main() {
      vec3 tint = mix(vec3(0.85, 1.0, 0.8), vec3(1.25, 1.15, 0.7), vVar * vVar);
      vec3 albedo = grassColor * tint * mix(0.35, 1.15, vT);
      vec3 E = vLm.x >= 0.0 ? rgbm(texture2D(lightmap, vLm), lmRange) : skyAmbient * 3.14159;
      if (vLm.x >= 0.0) {
        float use; float vis = liveSun(vWorld, vec3(0.0, 0.05, 0.0), use);
        if (use > 0.0) E = max(E + sunColor * (max(sunDir.y, 0.0) * vis - texture2D(sunTerm, vLm).r) * use, E * 0.08);
      }
      gl_FragColor = vec4(finish(albedo * E / 3.14159 * (0.8 + 0.5 * vT), exposure, wb), 1.0);
    }`,
  side: THREE.DoubleSide,
});

// the sky: a big sphere around you with the panorama and the sun's disc
const skyMesh = new THREE.Mesh(new THREE.SphereGeometry(4000, 48, 24), new THREE.ShaderMaterial({
  uniforms: shared,
  vertexShader: `varying vec3 vDir; void main() { vDir = normalize(position); gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0); gl_Position.z = gl_Position.w * 0.99999; }`,
  fragmentShader: /* glsl */`
    ${common}
    uniform sampler2D skyMap; uniform float lmRange, exposure, time; uniform vec3 wb, sunDir, sunColor; varying vec3 vDir;
    // the clouds drift: the upper sky slides slowly with the wind (two copies taking turns, so it never smears);
    // the horizon and the sun's glow stay where they are
    vec3 drift(vec3 d, float ph) {
      vec2 p = d.xz / max(d.y, 0.05) - vec2(0.8, 0.6) * ph * 0.06;
      return rgbm(texture2D(skyMap, equirect(normalize(vec3(p.x, 1.0, p.y)))), lmRange);
    }
    void main() {
      vec3 d = normalize(vDir);
      vec3 c = rgbm(texture2D(skyMap, equirect(d)), lmRange);
      float wC = smoothstep(0.05, 0.3, d.y) * (1.0 - smoothstep(0.96, 0.995, dot(d, sunDir)));
      if (wC > 0.0) {
        float a = fract(time / 24.0), b = fract(time / 24.0 + 0.5);
        vec3 moved = drift(d, a) * (1.0 - abs(2.0 * a - 1.0)) + drift(d, b) * (1.0 - abs(2.0 * b - 1.0));
        c = mix(c, moved, wC);
      }
      c += sunColor * smoothstep(0.99996, 0.99999, dot(d, sunDir)) * 4000.0;
      gl_FragColor = vec4(finish(c, exposure, wb), 1.0);
    }`,
  side: THREE.BackSide, depthWrite: false,
}));
skyMesh.frustumCulled = false;
skyMesh.renderOrder = -10;
scene.add(skyMesh);

// ------------------------------------------------------------------ your character (instead of plain hand models)
const character = createCharacter(scene, shared, common);
const myHands = createHands(shared, common, character.uniforms.lmAt);     // skinned WebXR hands, cartoon-styled
// the phaser in your right hand: navigation fires from its emitter
const phaser = createPhaser(myHands.toonMaterial, myHands.outlineMaterial);
phaser.visible = false;
scene.add(phaser);                                        // placed every frame: grip in your palm, barrel along where you point
character.state.on = localStorage.getItem('character') !== 'off';
let lmProbeT = 0;

// ------------------------------------------------------------------ loading
const gltf = new GLTFLoader();
const rgbmLoader = new THREE.ImageBitmapLoader();
rgbmLoader.setOptions({ premultiplyAlpha: 'none', colorSpaceConversion: 'none', imageOrientation: 'none' });

function loadRGBM(url, mip) {
  return new Promise((ok, fail) => rgbmLoader.load(url, (bmp) => {
    const t = new THREE.Texture(bmp);
    t.flipY = false; t.colorSpace = THREE.NoColorSpace; t.generateMipmaps = mip;
    t.minFilter = mip ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter; t.magFilter = THREE.LinearFilter;
    t.wrapS = mip ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping; t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    ok(t);
  }, undefined, fail));
}
const loadPlain = (url) => loadRGBM(url, false);
const detailCache = new Map();
function detailTexture(url) {
  if (detailCache.has(url)) return detailCache.get(url);
  const t = new THREE.Texture();
  t.colorSpace = THREE.NoColorSpace; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 4;
  t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true; t.flipY = false;
  rgbmLoader.load(base + url.replace(/^\//, ''), (bmp) => { t.image = bmp; t.needsUpdate = true; t.userData.ready = true; },
                  undefined, () => report('error', 'material detail missing: ' + url));
  detailCache.set(url, t);
  return t;
}

// ------------------------------------------------------------------ photorealism: room reflections, lamp glow
async function setupReflections(meta) {
  shared.probeOn.value = 0; shared.probeAtlas.value = null; shared.probeGrid.value = null; state.probeAtlases = null;
  const R = meta.reflections;
  if (!R || !R.probes || !R.probes.length || !R.grid) return;
  const buf = await (await fetch(state.pkg + R.grid.file)).arrayBuffer();
  const ids = new Uint16Array(buf), [dx, dy, dz] = R.grid.dims;
  if (ids.length !== dx * dy * dz) return;
  const f = new Float32Array(ids.length); for (let i = 0; i < ids.length; i++) f[i] = ids[i];
  const grid = new THREE.Data3DTexture(f, dx, dy, dz);
  grid.format = THREE.RedFormat; grid.type = THREE.FloatType; grid.minFilter = grid.magFilter = THREE.NearestFilter;
  grid.unpackAlignment = 1; grid.needsUpdate = true;
  const n = R.probes.length, boxes = new Float32Array(3 * n * 4);
  R.probes.forEach((p, i) => { for (let k = 0; k < 3; k++) boxes.set([p[k * 3], p[k * 3 + 1], p[k * 3 + 2], 1], (i * 3 + k) * 4); });
  const bt = new THREE.DataTexture(boxes, 3, n, THREE.RGBAFormat, THREE.FloatType);
  bt.minFilter = bt.magFilter = THREE.NearestFilter; bt.needsUpdate = true;
  shared.probeGrid.value = grid; shared.probeBoxes.value = bt;
  shared.probeGridMin.value.set(R.grid.min[0], R.grid.min[1], R.grid.min[2], R.grid.cell);
  shared.probeDims.value.set(dx, dy, dz);
  shared.probeAtlasInfo.value.set(R.atlas.cols, R.atlas.tileW, R.atlas.tileH, R.atlas.pad);
  shared.probeAtlasSize.value.set(R.atlas.cols * R.atlas.tileW, Math.ceil(n / R.atlas.cols) * R.atlas.tileH);
  state.probeAtlases = {};
}
function loadAtlas(url) {
  return loadRGBM(url, true).then((t) => { t.wrapS = THREE.ClampToEdgeWrapping; t.needsUpdate = true; return t; });
}

// a soft glow round each lamp: one quad per lamp, turned to face you, added on top of the picture
const glowMat = new THREE.ShaderMaterial({
  uniforms: { gain: { value: 0.4 } },
  vertexShader: /* glsl */`
    attribute vec3 centre; attribute vec3 tint; attribute vec2 corner;
    varying vec2 vC; varying vec3 vTint;
    void main() {
      vec4 c = viewMatrix * vec4(centre, 1.0);
      c.xyz += normalize(-c.xyz) * 0.12;                 // (in front of the fitting itself)
      c.xy += corner * 0.32;
      vC = corner * 2.0; vTint = tint;
      gl_Position = projectionMatrix * c;
    }`,
  fragmentShader: /* glsl */`
    uniform float gain; varying vec2 vC; varying vec3 vTint;
    void main() {
      float r2 = dot(vC, vC);
      float a = exp(-r2 * 5.0) * (1.0 - smoothstep(0.7, 1.0, r2));
      gl_FragColor = vec4(vTint * a * gain, 1.0);
    }`,
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
});
let glowMesh = null;
function setupGlows(meta) {
  if (glowMesh) { scene.remove(glowMesh); glowMesh.geometry.dispose(); glowMesh = null; }
  const L = meta.lamps || [];
  if (!L.length) return;
  const n = L.length, centre = new Float32Array(n * 12), tint = new Float32Array(n * 12), corner = new Float32Array(n * 8), idx = [];
  const cs = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
  L.forEach((l, i) => {
    const m = Math.max(l[3], l[4], l[5], 1e-3);
    for (let k = 0; k < 4; k++) {
      centre.set([l[0], l[1], l[2]], (i * 4 + k) * 3);
      tint.set([l[3] / m, l[4] / m * 0.92, l[5] / m * 0.8], (i * 4 + k) * 3);
      corner.set(cs[k], (i * 4 + k) * 2);
    }
    idx.push(i * 4, i * 4 + 1, i * 4 + 2, i * 4, i * 4 + 2, i * 4 + 3);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(centre.slice(), 3));
  g.setAttribute('centre', new THREE.BufferAttribute(centre, 3));
  g.setAttribute('tint', new THREE.BufferAttribute(tint, 3));
  g.setAttribute('corner', new THREE.BufferAttribute(corner, 2));
  g.setIndex(idx);
  glowMesh = new THREE.Mesh(g, glowMat);
  glowMesh.frustumCulled = false; glowMesh.renderOrder = 5; glowMesh.visible = realism.glow;
  scene.add(glowMesh);
}
function applyRealism() {
  shared.detailOn.value = realism.detail && perf.level < 2 ? 1 : 0;
  shared.probeOn.value = realism.refl && perf.level < 1 && shared.probeGrid.value && shared.probeAtlas.value ? 1 : 0;
  if (glowMesh) glowMesh.visible = realism.glow;
  sunShadowDirty = true;
  for (const k of ['refl', 'detail', 'glow', 'shadow']) localStorage.setItem('realism.' + k, realism[k] ? 'on' : 'off');
}

const status = (s) => { $('status').textContent = s; };

/** Builds the ray-test structure in a worker (the headset keeps running smoothly); on the page if that fails. */
async function buildBVHInBackground(geo) {
  const t0 = performance.now();
  try {
    const pa = geo.attributes.position;
    const position = new Float32Array(pa.count * 3);
    if (pa.isInterleavedBufferAttribute) for (let i = 0; i < pa.count; i++) { position[i * 3] = pa.getX(i); position[i * 3 + 1] = pa.getY(i); position[i * 3 + 2] = pa.getZ(i); }
    else position.set(pa.array.subarray(0, pa.count * 3));
    const index = geo.index.array.slice();
    const res = await new Promise((ok, fail) => {
      const w = new Worker(new URL('./bvh-worker.js', import.meta.url), { type: 'module' });
      const timer = setTimeout(() => { w.terminate(); fail(new Error('timed out')); }, 90000);
      w.onmessage = (e) => { clearTimeout(timer); w.terminate(); e.data.ok ? ok(e.data.bvh) : fail(new Error(e.data.error)); };
      w.onerror = (e) => { clearTimeout(timer); w.terminate(); fail(new Error(e.message || 'worker failed')); };
      w.postMessage({ position, index }, [position.buffer, index.buffer]);
    });
    geo.boundsTree = MeshBVH.deserialize(res, geo, { setIndex: true });
    report('vr', `ray tests ready in ${((performance.now() - t0) / 1000).toFixed(1)} s (background)`);
  } catch (e) {
    report('error', 'background ray tests: ' + e.message + ' (building on the page)');
    await new Promise((r) => setTimeout(r, 0));
    geo.computeBoundsTree();
  }
}

async function openPackage(path) {
  const loadStart = performance.now();
  await fontsReady;
  status('Loading the model…');
  state.ready = false;
  state.pkg = base + path;
  const meta = await (await fetch(state.pkg + 'meta.json')).json();
  state.meta = meta;
  try { await setupReflections(meta); } catch (e) { report('error', 'reflections: ' + e.message); }
  setupGlows(meta);
  // building
  const g = await gltf.loadAsync(state.pkg + meta.scene, (e) => {
    if (e.total) status(`Loading the model… ${Math.min(99, Math.round(e.loaded * 100 / e.total))}%`);
  });
  status('Preparing the model…');
  await new Promise((r) => setTimeout(r, 0));
  g.scene.updateMatrixWorld(true);
  setupStacks(g.asset && g.asset.extras && g.asset.extras.stacks);
  const root = new THREE.Group();
  const meshes = [], doorMeshes = new Map();                          // door leaves ("door:<id>") move on their own
  g.scene.traverse((o) => {
    if (!o.isMesh) return;
    // (the glTF loader turns "door:3" into "door3": accept both)
    const dm = [o.name, o.parent && o.parent.name].map((n) => /^door:?(\d+)(_\d+)?$/.exec(n || '')).find(Boolean);
    if (dm) { const id = +dm[1]; if (!doorMeshes.has(id)) doorMeshes.set(id, []); doorMeshes.get(id).push(o); }
    else meshes.push(o);
  });
  const pos0 = meshes.length && meshes[0].geometry.attributes.position;
  const shared = meshes.length > 1 && meshes.every((m) => m.geometry.attributes.position === pos0 && m.geometry.index && m.matrixWorld.equals(meshes[0].matrixWorld));
  let collider;
  if (shared || meshes.length === 1) {
    // The headset package: every surface shares one block of vertices. Use it as it is, as one object with a
    // group per surface (one draw each). (Copying it per surface was ~4 GB of work on the Quest and froze it.)
    // Big models come in areas ("chunk<i>", with bounds): one object per area, so only the areas in view are drawn.
    const matCache = new Map();
    const matFor = (src) => { if (!matCache.has(src)) matCache.set(src, buildingMaterial(src)); return matCache.get(src); };
    const areas = new Map();
    let solidCount = 0;
    for (const m of meshes) {
      const holder = [m, m.parent].find((o) => o && /^chunk\d+/.test(o.name));
      const key = holder ? holder.name : 'all';
      if (!areas.has(key)) areas.set(key, { list: [], bounds: holder && holder.userData && holder.userData.bounds, hideBeyond: holder && holder.userData && holder.userData.hideBeyond });
      areas.get(key).list.push(m);
      if (!m.material.transparent) solidCount += m.geometry.index.count;
    }
    for (const { list, bounds, hideBeyond } of areas.values()) {
      const geo = new THREE.BufferGeometry();
      for (const [k, a] of Object.entries(meshes[0].geometry.attributes)) geo.setAttribute(k, a);
      const index = new Uint32Array(list.reduce((n, m) => n + m.geometry.index.count, 0)), mats = [];
      let at = 0;
      for (const m of list) {
        index.set(m.geometry.index.array, at);
        geo.addGroup(at, m.geometry.index.count, mats.length);
        mats.push(matFor(m.material));
        at += m.geometry.index.count;
      }
      geo.setIndex(new THREE.BufferAttribute(index, 1));
      const mesh = new THREE.Mesh(geo, mats);
      mesh.applyMatrix4(meshes[0].matrixWorld);
      if (bounds) {                                                           // (from the Mac: no need to scan the vertices)
        const box = new THREE.Box3(new THREE.Vector3(bounds[0], bounds[1], bounds[2]), new THREE.Vector3(bounds[3], bounds[4], bounds[5]));
        geo.boundingBox = box; geo.boundingSphere = box.getBoundingSphere(new THREE.Sphere());
      } else mesh.frustumCulled = false;
      root.add(mesh);
      state.building.push(...mats.map(() => mesh));
      if (hideBeyond && geo.boundingBox) state.smallAreas.push({ mesh, box: geo.boundingBox, hideBeyond });
    }
    let at = 0;
    // what the laser / jumping / floor checks hit: the solid surfaces (not glass), same vertices
    const solid = new Uint32Array(solidCount);
    at = 0;
    for (const m of meshes) if (!m.material.transparent) { solid.set(m.geometry.index.array, at); at += m.geometry.index.count; }
    const cg = new THREE.BufferGeometry();
    for (const [k, a] of Object.entries(meshes[0].geometry.attributes)) cg.setAttribute(k, a);
    cg.setIndex(new THREE.BufferAttribute(solid, 1));
    try { collectGlass(meshes.filter((m) => isRealGlass(m.material))
                          .map((m) => ({ geo: m.geometry, matrix: meshes[0].matrixWorld, index: m.geometry.index.array }))); } catch (e) { report('error', 'glass: ' + e.message); }
    collider = new THREE.Mesh(cg, new THREE.MeshBasicMaterial({ visible: false }));
    collider.applyMatrix4(meshes[0].matrixWorld);
    collider.updateMatrixWorld(true);
  } else {
    // other layouts: one object per surface, as they come
    for (const m of meshes) {
      const mesh = new THREE.Mesh(m.geometry, buildingMaterial(m.material));
      mesh.applyMatrix4(m.matrixWorld);
      root.add(mesh);
      state.building.push(mesh);
      if (!m.material.transparent) { m.geometry.computeBoundsTree(); mesh.updateMatrixWorld(true); state.colliders.push(mesh); }
    }
    try { collectGlass(meshes.filter((m) => isRealGlass(m.material)).map((m) => ({ geo: m.geometry, matrix: m.matrixWorld }))); } catch (e) { report('error', 'glass: ' + e.message); }
  }
  // doors you can open
  const doorMats = new Map();
  for (const d of meta.doors || []) {
    const parts = doorMeshes.get(d.id);
    if (!parts) continue;
    const obj = new THREE.Group();
    obj.matrixAutoUpdate = false;
    for (const m of parts) {
      if (!doorMats.has(m.material)) doorMats.set(m.material, buildingMaterial(m.material));   // (shared, so closed doors merge)
      const mesh = new THREE.Mesh(m.geometry, doorMats.get(m.material));
      m.geometry.computeBoundsTree();
      mesh.userData.doorLeaf = state.doors.length;
      obj.add(mesh);
      state.colliders.push(mesh);
    }
    root.add(obj);
    state.doors.push({ meta: d, obj, amount: 0, target: 0, sign: d.fixed ? d.sign : 1, pivotN: d.fixed ? d.pivotN : 0,
                       mean: new THREE.Vector3(...d.mean), u: new THREE.Vector3(...d.u), n: new THREE.Vector3(...d.n), box: d.box });
  }
  // Fewer draws: closed doors (and drawers, cupboard doors) are drawn merged, one draw per surface per 24 m area;
  // the open ones on their own (see rebuildDoorCell).
  state.doorCells = [];
  {
    const cells = new Map();
    for (const d of state.doors) {
      const key = Math.floor(d.mean.x / 24) + ',' + Math.floor(d.mean.z / 24);
      if (!cells.has(key)) cells.set(key, { doors: [], merged: [], box: new THREE.Box3() });
      const c = cells.get(key); c.doors.push(d);
      d.obj.traverse((o) => { if (o.isMesh) { if (!o.geometry.boundingBox) o.geometry.computeBoundingBox(); c.box.union(o.geometry.boundingBox); } });
    }
    for (const c of cells.values()) {
      c.root = root;
      for (const d of c.doors) d.cell = c;
      rebuildDoorCell(c);
      state.doorCells.push(c);
    }
  }
  if (collider) {
    status('Preparing jumping and the laser…');
    await buildBVHInBackground(collider.geometry);
    state.colliders.push(collider);
  }
  scene.add(root);
  state.localObjs.push(root);
  // plants
  // Plants by area (12 m squares), each with a near and a far version: within ~18 m you see the near one,
  // beyond it the far one (a few thousand triangles a tree); areas out of view aren't drawn at all.
  for (const p of meta.plants || []) {
    status('Loading plants…');
    const pg = await gltf.loadAsync(base + p.model.replace(/^\//, ''));
    const fg = p.far ? await gltf.loadAsync(base + p.far.replace(/^\//, '')).catch(() => null) : null;
    const groups = new Map();
    for (const a of p.instances) {
      const m = new THREE.Matrix4().fromArray(a), at = new THREE.Vector3().setFromMatrixPosition(m);
      const key = Math.floor(at.x / PLANT_CELL) + ',' + Math.floor(at.z / PLANT_CELL);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ m, at });
    }
    const matCache = new Map();
    const make = (src, list) => {
      const out = [];
      src.traverse((o) => {
        if (!o.isMesh) return;
        if (!matCache.has(o.material)) {
          const foliage = !!(o.material.userData.avr && o.material.userData.avr.foliage) || o.material.alphaTest > 0;
          matCache.set(o.material, plantMaterial(o.material, foliage));
        }
        const im = new THREE.InstancedMesh(o.geometry, matCache.get(o.material), list.length);
        list.forEach((x, i) => im.setMatrixAt(i, x.m));
        im.computeBoundingSphere();
        im.visible = false;
        scene.add(im);
        out.push(im);
      });
      return out;
    };
    for (const list of groups.values()) {
      const centre = list.reduce((c, x) => c.add(x.at), new THREE.Vector3()).divideScalar(list.length);
      // shrubs and small plants switch to their simple version sooner (dozens are in view in a courtyard)
      const small = /shrub|fern|pachira|potted|calathea/.test(p.model);
      state.plantCells.push({ centre, near: make(pg.scene, list), far: fg ? make(fg.scene, list) : null, lod: null, nearDist: small ? 9 : PLANT_NEAR });
    }
  }
  // grass
  if (meta.grass && meta.grass.file) {
    status('Growing grass…');
    const buf = new Float32Array(await (await fetch(state.pkg + meta.grass.file)).arrayBuffer());
    grassMaterial.uniforms.grassColor.value.set(...meta.grass.color);
    const blade = new THREE.BufferGeometry();
    blade.setAttribute('position', new THREE.BufferAttribute(new Float32Array(21), 3));
    blade.setIndex([0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4, 4, 5, 6]);
    const F = meta.grass.floatsPerBlade, cs = meta.grass.cellSize;
    for (const [cx, cz, start, count] of meta.grass.cells) {
      const geo = new THREE.InstancedBufferGeometry();
      geo.index = blade.index; geo.attributes.position = blade.attributes.position;
      const ib = new THREE.InstancedInterleavedBuffer(buf.subarray(start * F, (start + count) * F), F);
      geo.setAttribute('root', new THREE.InterleavedBufferAttribute(ib, 4, 0));
      geo.setAttribute('shape', new THREE.InterleavedBufferAttribute(ib, 4, 4));
      geo.setAttribute('lmuv', new THREE.InterleavedBufferAttribute(ib, 2, 8));
      geo.instanceCount = count;
      const y = buf[start * F + 1];
      geo.boundingSphere = new THREE.Sphere(new THREE.Vector3((cx + 0.5) * cs, y + 0.1, (cz + 0.5) * cs), cs * 0.75);
      const mesh = new THREE.Mesh(geo, grassMaterial);
      mesh.userData.centre = geo.boundingSphere.center;
      state.grassCells.push(mesh);
      scene.add(mesh);
    }
  }
  // times of day
  $('times').innerHTML = '';
  for (const p of meta.presets) {
    const b = document.createElement('button');
    b.textContent = p.label; b.dataset.id = p.id; b.onclick = () => setPreset(p.id);
    $('times').appendChild(b);
  }
  await setPreset(meta.defaultPreset || meta.presets[0].id);
  goToStart();
  status(`${meta.name} · ${state.building.length} surfaces`);
  if (window.avrClient) {                                             // (a client website: the project's own title)
    const t = await fetch(state.pkg + 'client-title.json').then((r) => r.json()).catch(() => null);
    if (t && t.title) { document.querySelector('#ui h1').textContent = t.title; document.title = t.title; status('Drag to look around · W A S D to walk'); }
  }
  report('vr', `loaded ${meta.name} in ${((performance.now() - loadStart) / 1000).toFixed(1)} s`);
  state.ready = true; snowMapFor = null;
  $('vr').disabled = !navigator.xr;
}

async function setPreset(id) {
  const p = state.meta.presets.find((x) => x.id === id) || state.meta.presets[0];
  status(`Light: ${p.label}…`);
  if (!state.lightmaps[p.id]) state.lightmaps[p.id] = await loadRGBM(state.pkg + p.lightmap, false);
  if (!state.skies[p.id]) state.skies[p.id] = await loadRGBM(state.pkg + p.sky, true);
  if (p.sunTerm && !state.sunTerms[p.id]) {
    try { const t = await loadPlain(state.pkg + p.sunTerm); t.format = THREE.RedFormat; state.sunTerms[p.id] = t; }   // (1 byte a pixel)
    catch (e) { report('error', 'sun ' + p.id + ': ' + e.message); }
  }
  shared.sunTerm.value = state.sunTerms[p.id] || null;
  sunShadowDirty = true;
  if (p.probes && state.probeAtlases && !state.probeAtlases[p.id]) {
    try { state.probeAtlases[p.id] = await loadAtlas(state.pkg + p.probes); } catch (e) { report('error', 'reflections ' + p.id + ': ' + e.message); }
  }
  shared.probeAtlas.value = (state.probeAtlases && state.probeAtlases[p.id]) || null;
  applyRealism();
  state.preset = p;
  for (const b of document.querySelectorAll('#times button')) b.classList.toggle('on', b.dataset.id === p.id);
  shared.lightmap.value = state.lightmaps[p.id];
  // only one time of day's light kept (a big model's are ~60 MB each on the Quest)
  for (const id of Object.keys(state.lightmaps)) if (id !== p.id) { state.lightmaps[id].dispose(); delete state.lightmaps[id]; }
  for (const id of Object.keys(state.sunTerms)) if (id !== p.id) { state.sunTerms[id].dispose(); delete state.sunTerms[id]; }
  shared.skyMap.value = state.skies[p.id];
  shared.lmRange.value = state.meta.lightmapRange || 8;
  shared.sunDir.value.set(...p.sun).normalize();
  shared.sunColor.value.set(...p.sunColor);
  shared.skyAmbient.value.set(...p.skyAmbient);
  shared.skyE.value = p.skyE;
  shared.wb.value.set(...(p.whiteBalance || [1, 1, 1]));
  state.exposure = p.exposure || 1;
  applyExposure();
  showToast(p.label);
  status(`${state.meta.name} · ${p.label}`);
}
function applyExposure() { shared.exposure.value = state.exposure * state.userExposure; }

// ------------------------------------------------------------------ moving around
const raycaster = new THREE.Raycaster();
raycaster.firstHitOnly = true;
const tmp = new THREE.Vector3(), tmp2 = new THREE.Vector3(), tmpQ = new THREE.Quaternion();

function floorBelow(x, y, z) {
  raycaster.set(new THREE.Vector3(x, y, z), new THREE.Vector3(0, -1, 0));
  raycaster.far = 50;
  const h = raycaster.intersectObjects(state.colliders, false)[0];
  raycaster.far = Infinity;
  return h ? h.point.y : null;
}
// ------------------------------------------------------------------ plants: detail by distance
const PLANT_CELL = 16, PLANT_NEAR = 13;            // (bigger areas: fewer draws)
// small pieces (furniture, fittings, posts): drawn only within a distance that suits their size
let smallT = 0;
function updateSmallAreas(dt, head) {
  smallT -= dt; if (smallT > 0) return; smallT = 0.2;
  for (const a of state.smallAreas) a.mesh.visible = a.box.distanceToPoint(head) < a.hideBeyond * perf.detail;
}
function updatePlants(head) {
  for (const c of state.plantCells) {
    const d = c.centre.distanceTo(head);
    // a little hysteresis so a tree on the boundary doesn't flick between versions
    const nd = (c.nearDist || PLANT_NEAR) * perf.detail;
    const near = !c.far || (c.lod === 'near' ? d < nd + 2 : d < nd - 2);
    c.lod = near ? 'near' : 'far';
    const show = !state.live && (c.nearDist >= PLANT_NEAR || d < 70 * perf.detail);   // (shrubs aren't drawn far away)
    for (const m of c.near) m.visible = show && near;
    if (c.far) for (const m of c.far) m.visible = show && !near;
  }
}

// ------------------------------------------------------------------ doors
// The leaves were found on the Mac (see Doors.swift): each swings (~83 degrees, away from you), slides or
// lifts. Point the laser at a door and quick-pinch, or push it with your hand. A double door's leaves move together.
const DOOR_SWING = 1.45;
const doorM = new THREE.Matrix4(), doorT = new THREE.Matrix4(), doorR = new THREE.Matrix4();
function doorTransform(d, out) {
  out.identity();
  if (d.amount <= 0) return out;
  const b = d.box, k = d.meta.kind;
  if (k === 'swing') {
    const h = d.mean.clone().addScaledVector(d.u, d.meta.hingeU).addScaledVector(d.n, d.pivotN);
    return out.makeTranslation(h.x, h.y, h.z).multiply(doorR.makeRotationY(d.sign * DOOR_SWING * d.amount)).multiply(doorT.makeTranslation(-h.x, -h.y, -h.z));
  }
  if (k === 'slide') {
    const dir = d.u.clone().multiplyScalar(d.meta.hingeU - d.meta.freeU >= 0 ? 1 : -1).multiplyScalar((b[1] - b[0]) * 0.92 * d.amount);
    return out.makeTranslation(dir.x, dir.y, dir.z);
  }
  if (k === 'drawer') return out.makeTranslation(d.n.x * d.meta.travel * d.amount, 0, d.n.z * d.meta.travel * d.amount);
  if (k === 'flap') {                                                   // (an oven / dishwasher door: hinged along the bottom)
    const h = d.mean.clone().addScaledVector(d.n, b[3]); h.y = b[4];
    return out.makeTranslation(h.x, h.y, h.z).multiply(doorR.makeRotationAxis(d.u, d.sign * DOOR_SWING * d.amount)).multiply(doorT.makeTranslation(-h.x, -h.y, -h.z));
  }
  return out.makeTranslation(0, (b[5] - b[4]) * 0.95 * d.amount, 0);     // lift
}
function toggleLeaf(d, viewer) {
  if (d.target > 0) { d.target = 0; return; }
  if (d.meta.fixed) { d.target = 1; doorCellChanged(d); return; }      // (cabinets and appliances only open outwards)
  const side = viewer.clone().sub(d.mean).dot(d.n) >= 0 ? 1 : -1;
  d.pivotN = side > 0 ? d.box[2] : d.box[3];                       // hinge on the far face
  const free = d.u.clone().multiplyScalar(d.meta.freeU - d.meta.hingeU);
  const moved = free.clone().applyMatrix4(doorR.makeRotationY(0.3)).sub(free);
  d.sign = moved.dot(d.n) * side < 0 ? 1 : -1;                     // the free edge swings away from you
  d.target = 1;
  doorCellChanged(d);
}
function toggleDoor(i, viewer) {
  const d0 = state.doors[i];
  if (!d0) return;
  const opening = d0.target === 0;
  for (const d of state.doors) if (d.meta.door === d0.meta.door) toggleLeaf(d, viewer);
  const what = d0.meta.kind === 'drawer' ? 'drawer' : 'door';
  if (!d0.meta.fixed) showToast(opening ? 'Opening the door' : 'Closing the door');
  sfx.cabinet && d0.meta.fixed && sfx.cabinet(what, opening);
}
// Closed doors, drawers and cabinet doors in an area are drawn merged (one draw per surface); the ones that are
// open or moving are taken out of it and drawn on their own. (Rebuilt when one starts to open or ends closed.)
function doorCellChanged(d) { if (d.cell) d.cell.dirty = true; }
function rebuildDoorCell(c) {
  for (const m of c.merged) { m.parent && m.parent.remove(m); m.geometry.dispose(); }
  c.merged = [];
  const byMat = new Map();
  for (const d of c.doors) {
    const closed = d.amount === 0 && d.target === 0;
    d.obj.visible = !closed;
    if (closed) d.obj.traverse((o) => { if (o.isMesh) { if (!byMat.has(o.material)) byMat.set(o.material, []); byMat.get(o.material).push(o.geometry); } });
  }
  for (const [mat, geos] of byMat) {
    try {
      const g = geos.length === 1 ? geos[0].clone() : mergeGeometries(geos, false);
      if (!g) continue;
      const mesh = new THREE.Mesh(g, mat);
      c.root.add(mesh); c.merged.push(mesh);
    } catch (e) { for (const d of c.doors) d.obj.visible = true; }
  }
  c.dirty = false;
  sunShadowDirty = true;
}
function updateDoors(dt) {
  for (const d of state.doors) {
    if (d.amount === d.target) continue;
    const speed = d.meta.kind === 'swing' ? 1.5 : d.meta.kind === 'drawer' ? 1.8 : d.meta.kind === 'flap' ? 1.2 : 1.0;
    d.amount += Math.max(-dt * speed, Math.min(dt * speed, d.target - d.amount));
    doorTransform(d, d.obj.matrix);
    d.obj.matrixWorldNeedsUpdate = true;
    if (d.amount === 0 && d.target === 0) doorCellChanged(d);            // (closed again: back into the merged draw)
  }
  for (const c of state.doorCells) if (c.dirty) rebuildDoorCell(c);
  // push a closed door with your hand and it swings open
  if (!renderer.xr.isPresenting) return;
  const now = performance.now();
  for (const h of hands) {
    if (!h.source || !h.source.hand) continue;
    const tip = jointPos(h, 'index-finger-tip');
    if (!tip) continue;
    state.doors.forEach((d, i) => {
      if (d.target > 0 || now < (d.coolUntil || 0)) return;
      const v = tip.clone().sub(d.mean), uu = v.dot(d.u), nn = v.dot(d.n), b = d.box;
      if (uu > Math.min(b[0], b[1]) && uu < Math.max(b[0], b[1]) && tip.y > b[4] && tip.y < b[5] && nn > b[2] - 0.035 && nn < b[3] + 0.035) {
        for (const e of state.doors) if (e.meta.door === d.meta.door) e.coolUntil = now + 1500;
        toggleDoor(i, headWorld());
      }
    });
  }
}
/** For Mac rendering: the doors that aren't closed, as [id, amount, sign, pivotN]. */
const doorStates = () => state.doors.map((d, i) => [i, +d.amount.toFixed(3), d.sign, +d.pivotN.toFixed(4)]).filter((x) => x[1] > 0);

/** Where to stand at the start: the floor under Archicad's camera (the first surface at least 1 m below it,
 *  so a counter the camera stands over isn't taken for the floor). If the camera is an aerial view (no floor
 *  within 3.5 m below), you stand on the ground instead: below the camera, or further along the way it looks
 *  (where the building is) if there's nothing below it. */
function startSpot(x, y, z, forward) {
  const down = new THREE.Vector3(0, -1, 0);
  const upHits = (px, py, pz) => {
    raycaster.set(new THREE.Vector3(px, py, pz), down); raycaster.far = 2000;
    const first = raycaster.firstHitOnly; raycaster.firstHitOnly = false;
    const hits = raycaster.intersectObjects(state.colliders, false).filter((h) => h.face && h.face.normal.y > 0.7);
    raycaster.firstHitOnly = first; raycaster.far = Infinity;
    return hits.sort((a, b) => a.distance - b.distance);
  };
  const hits = upHits(x, y, z).filter((h) => h.distance >= 1.0);
  if (hits.length && hits[0].distance <= 3.5) return { x, y: hits[0].point.y, z };          // eye-level camera
  if (hits.length) return { x, y: hits[0].point.y, z };                                     // aerial: the open ground (or roof) below, never a basement
  const f = new THREE.Vector3(forward.x, 0, forward.z);
  if (f.lengthSq() < 1e-6) f.set(0, 0, -1);
  f.normalize();
  const top = state.meta.boundsMax[1] + 5;
  for (let d = 2; d < 600; d += 2) {                                                          // walk out along the view
    const px = x + f.x * d, pz = z + f.z * d, h = upHits(px, top, pz);
    if (h.length) return { x: px, y: h[0].point.y, z: pz };
  }
  return { x, y: state.meta.boundsMin[1], z };
}
function headWorld(out = new THREE.Vector3()) { return camera.getWorldPosition(out); }

function goToStart(why = 'start') {
  if (renderer.xr.isPresenting) report('jump', `go to start (${why})`);
  const c = state.meta.camera;
  if (!c || !c.position) return;
  const [x, y, z] = c.position;
  const f = new THREE.Vector3(...c.forward);
  const yaw = Math.atan2(-f.x, -f.z);
  rig.rotation.set(0, yaw, 0);
  // Life-size: you stand on the floor below Archicad's camera at your own real eye height (the headset knows
  // it). Using the camera's eye height instead made you float or sink, and everything looked too small or big.
  const spot = startSpot(x, y, z, f);
  rig.position.set(spot.x, spot.y, spot.z);
  if (!renderer.xr.isPresenting) { camera.position.set(0, 1.65, 0); camera.rotation.set(Math.asin(Math.max(-0.9, Math.min(0.9, f.y))), 0, 0); }
  // put your head (not the rig origin) on the spot
  rig.updateMatrixWorld(true);
  const h = headWorld();
  rig.position.x += spot.x - h.x; rig.position.z += spot.z - h.z;
}

// Floors above / below where you stand: every upward-facing surface straight above or below you with room to
// stand on it (2 m clear above), at least 1.5 m from your own floor
function floorLevels(x, z) {
  const rc = new THREE.Raycaster(new THREE.Vector3(x, 1e4, z), new THREE.Vector3(0, -1, 0));
  rc.firstHitOnly = false;
  const hits = rc.intersectObjects(state.colliders, false).filter((h) => h.face);
  const ys = hits.map((h) => ({ y: h.point.y, up: h.face.normal.clone().transformDirection(h.object.matrixWorld).y })).sort((a, b) => a.y - b.y);
  const out = [];
  for (let i = 0; i < ys.length; i++) {
    if (ys[i].up < 0.7) continue;
    const above = ys.slice(i + 1).find((o) => o.y > ys[i].y + 0.05);
    if (above && above.y - ys[i].y < 2.0) continue;
    if (!out.length || ys[i].y - out[out.length - 1] > 1.5) out.push(ys[i].y); else out[out.length - 1] = ys[i].y;
  }
  return out;
}
function jumpFloor(dir) {
  const h = headWorld(), here = rig.position.y;
  const levels = floorLevels(h.x, h.z);
  const next = dir > 0 ? levels.find((y) => y > here + 1.5) : [...levels].reverse().find((y) => y < here - 1.5);
  if (next === undefined) { showToast(dir > 0 ? 'No floor above here' : 'No floor below here'); return; }
  teleportTo(new THREE.Vector3(h.x, next, h.z), dir > 0 ? 'floor up' : 'floor down');
  showToast(dir > 0 ? 'Up a floor' : 'Down a floor');
}
function teleportTo(p, why = 'laser') {
  const h = headWorld();
  report('jump', `${why}: ${h.toArray().map((v) => v.toFixed(1))} -> ${[p.x, p.y, p.z].map((v) => v.toFixed(1))}`);
  rig.position.x += p.x - h.x; rig.position.z += p.z - h.z; rig.position.y = p.y;
  arrive(new THREE.Vector3(p.x, p.y, p.z));
}
function snapTurn(a) {
  const h = headWorld();
  rig.position.sub(h).applyAxisAngle(new THREE.Vector3(0, 1, 0), a).add(h);
  rig.rotation.y += a;
}

// ------------------------------------------------------------------ hands and controllers
const handFactory = new XRHandModelFactory(), ctrlFactory = new XRControllerModelFactory();
const marker = new THREE.Mesh(new THREE.RingGeometry(0.22, 0.3, 40).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0x9fcb92, transparent: true, opacity: 0.85, depthTest: false }));
marker.renderOrder = 998; marker.visible = false; scene.add(marker);

const hands = [0, 1].map((i) => {
  const ray = renderer.xr.getController(i), grip = renderer.xr.getControllerGrip(i), hand = renderer.xr.getHand(i);
  const ctrlModel = ctrlFactory.createControllerModel(grip), handModel = handFactory.createHandModel(hand, 'mesh');
  grip.add(ctrlModel);
  hand.add(handModel);
  rig.add(ray, grip, hand);
  // the beam: a thin glowing rod, 1 m long (scaled to the hit), starting at the phaser's emitter
  const beamGeo = new THREE.CylinderGeometry(0.0016, 0.0016, 1, 8, 1, true).rotateX(Math.PI / 2).translate(0, 0, -0.5);
  const laser = new THREE.Mesh(beamGeo, new THREE.MeshBasicMaterial({ color: 0xf0e2d3, transparent: true, opacity: 0.85, depthTest: false,
                                                                      blending: THREE.AdditiveBlending, toneMapped: false }));
  laser.position.set(0, -0.01, -0.01);
  laser.renderOrder = 999; laser.visible = false; ray.add(laser);
  const h = { ray, grip, hand, laser, ctrlModel, handModel, source: null, pinch: false, pinchAt: 0, pinchTarget: null, grabFrom: null, grabbing: false, grabUp: false,
              target: null, prev: [], snapReady: true, touching: false };
  ray.addEventListener('connected', (e) => {
    h.source = e.data;
    if (e.data.handedness === 'right') { phaserHand = h; phaser.visible = true; }           // the phaser goes in the right hand
  });
  ray.addEventListener('disconnected', () => { h.source = null; laser.visible = false; if (phaserHand === h) { phaserHand = null; phaser.visible = false; } });
  ray.addEventListener('selectstart', () => { h.pinchEvt = true; });
  ray.addEventListener('selectend', () => { h.pinchEvt = false; });
  return h;
});
// the phaser, held: its grip where your palm closes (the controller's grip, or the middle of your palm with
// hand tracking), the barrel along where you point, the top along the back of your hand; the beam leaves the
// emitter and ends where you're pointing
let phaserHand = null;
const phSmooth = { on: false };
const phQ = new THREE.Quaternion(), phM = new THREE.Matrix4(), phP = new THREE.Vector3(), phF = new THREE.Vector3(),
      phU = new THREE.Vector3(), phR = new THREE.Vector3(), phA = new THREE.Vector3(), phB = new THREE.Vector3();
function placePhaser(dt = 1 / 72) {
  const h = phaserHand;
  for (const x of hands) x.holdFrame = null;
  arcMesh.visible = false;
  if (!h || !h.source || !renderer.xr.isPresenting || h.source.hand) { phaser.visible = false; phSmooth.on = false; return; }   // (the phaser comes with the controller)
  if (!h.source.hand) h.holdFrame = phaser.userData.hold;
  const j = h.hand.joints, jv = (n) => j && j[n] && j[n].visible ? j[n] : null;
  const wrist = jv('wrist'), knuckle = jv('middle-finger-phalanx-proximal'), idx = jv('index-finger-phalanx-proximal'), pinky = jv('pinky-finger-phalanx-proximal');
  let palm = null;
  if (h.source.hand && wrist && knuckle && idx && pinky) {
    // hand tracking: the phaser is fixed to your hand like a real one in your grip, so it follows every turn of
    // the wrist exactly. The hand's own frame, from the joint positions: forward = wrist to the middle knuckle,
    // up = the thumb side (index knuckle away from the pinky knuckle), the palm on the left.
    const w = wrist.getWorldPosition(phA), k = knuckle.getWorldPosition(phB);
    phF.copy(k).sub(w).normalize();
    phU.copy(idx.getWorldPosition(phP)).sub(pinky.getWorldPosition(phR));
    phU.addScaledVector(phF, -phU.dot(phF)).normalize();
    phR.crossVectors(phF, phU);                                                       // back of the hand (outwards)
    palm = w.lerp(k, 0.75).addScaledVector(phR, -0.028);                              // inside the closed fist
  } else {
    // controller: the controller's pointing direction (rigid with the controller anyway), grip in the palm
    h.ray.updateWorldMatrix(true, false);
    h.ray.getWorldQuaternion(phQ);
    phF.set(0, 0, -1).applyQuaternion(phQ);
    phU.set(0, 1, 0).applyQuaternion(phQ);
    phU.addScaledVector(phF, -phU.dot(phF)).normalize();
    phR.crossVectors(phF, phU);
    if (h.grip.visible) palm = h.grip.getWorldPosition(phA);
  }
  phM.makeBasis(phR, phU, phB.copy(phF).negate());
  phQ.setFromRotationMatrix(phM).multiply(PHASER_TURN);                               // (your fine-tuning on top)
  if (palm) phP.copy(palm).sub(phB.copy(PHASER_HOLD).sub(PHASER_MOVE).applyQuaternion(phQ));
  else h.ray.getWorldPosition(phP).addScaledVector(phU, -0.012);
  // a touch of smoothing against tracking jitter (about 30 ms), never lagging a real turn of the wrist
  const k2 = 1 - Math.exp(-dt * 30);
  if (!phSmooth.on || phaser.position.distanceTo(phP) > 0.25) { phaser.position.copy(phP); phaser.quaternion.copy(phQ); phSmooth.on = true; }
  else { phaser.position.lerp(phP, k2); phaser.quaternion.slerp(phQ, k2); }
  phaser.visible = true;
  phaser.updateMatrixWorld(true);
  // the beam rides on the emitter and fires straight out of the barrel (aiming follows the phaser too)
  const L = h.laser, tip = phaser.userData.tip;
  if (L.parent !== tip) { tip.add(L); L.position.set(0, 0, 0); L.quaternion.identity(); }
}
// how the phaser sits in your hand, in the axes of the phaser diagram (Phaser hold review/phaser-axes.html):
//   YAW + = barrel swings right (outwards), ROLL + = clockwise as you look along the barrel, PITCH + = tip up;
//   moves in cm along the phaser: back (+) / forward, left (+) / right, up (+) / down. Rotations pivot on the grip.
const PHASER_SET = { yaw: -6, roll: 0, pitch: 0, backCm: 0.5, leftCm: 1.5, upCm: 0, beamDown: 5 };   // (angles from the hand's own frame)   // (back is on top of the 2 cm in HOLD)
const d2r = Math.PI / 180;
const PHASER_TURN = new THREE.Quaternion().setFromEuler(new THREE.Euler(PHASER_SET.pitch * d2r, -PHASER_SET.yaw * d2r, -PHASER_SET.roll * d2r, 'YZX'));
const PHASER_MOVE = new THREE.Vector3(-PHASER_SET.leftCm, PHASER_SET.upCm, PHASER_SET.backCm).multiplyScalar(0.01);
// where a hand aims from: the phaser's emitter and barrel in the right hand, else the hand's pointing ray
function aimRay(h) {
  if (h === phaserHand && phaser.visible) {
    phaser.userData.tip.getWorldPosition(tmp); phaser.getWorldQuaternion(tmpQ);
  } else { h.ray.getWorldPosition(tmp); h.ray.getWorldQuaternion(tmpQ); }
  raycaster.set(tmp, tmp2.set(0, 0, -1).applyQuaternion(tmpQ));
}
const jointPos = (h, name) => { const j = h.hand.joints && h.hand.joints[name]; return j && j.visible ? j.getWorldPosition(new THREE.Vector3()) : null; };

// pinch: the browser's select event, or your thumb and index tips within 1.8 cm (released at 3 cm). A small
// copper ring between the tips shows a pinch coming, and turns green when it lands.
const pinchRings = [0, 1].map(() => {
  const m = new THREE.Mesh(new THREE.TorusGeometry(0.012, 0.0018, 8, 32), new THREE.MeshBasicMaterial({ color: 0xa56233, transparent: true, depthTest: false }));
  m.renderOrder = 1002; m.visible = false; scene.add(m); return m;
});
function updatePinch(h, i) {
  const ring = pinchRings[i];
  ring.visible = false;
  if (!h.source || !h.source.hand) { h.pinch = !!h.pinchEvt; return; }
  h.pinch = false; return;                                            // (tracked hands no longer jump: no thumb press / pinch rings)
  if (h.source.handedness === 'right') return thumbPress(h, ring);
  const t = jointPos(h, 'thumb-tip'), x = jointPos(h, 'index-finger-tip');
  if (!t || !x) { h.pinch = !!h.pinchEvt; return; }
  const d = t.distanceTo(x);
  if (d < 0.018) h.pinchJ = true; else if (d > 0.032) h.pinchJ = false;
  h.pinch = !!(h.pinchEvt || h.pinchJ);
  if (d < 0.06) {
    ring.visible = true;
    ring.position.copy(t).lerp(x, 0.5);
    ring.lookAt(headWorld());
    ring.scale.setScalar(h.pinch ? 0.8 : 0.8 + (d - 0.018) * 12);
    ring.material.color.setHex(h.pinch ? 0x9fcb92 : 0xa56233);
    ring.material.opacity = h.pinch ? 1 : Math.max(0.25, 1 - (d - 0.018) / 0.042);
  }
}

// the phaser's trigger (hand tracking): press your thumb down onto the side of your index finger, anywhere along
// it (from the base of the hand to the middle of the finger), like pressing a button on the grip. Measured from the
// thumb tip to the index finger's bones (they run through the middle of the finger): pressed within 2.8 cm,
// released again beyond 4.2 cm. It fires the moment your thumb comes down. Pinching doesn't fire it.
const THUMB_ON = 0.028, THUMB_OFF = 0.042;
const INDEX_CHAIN = ['index-finger-metacarpal', 'index-finger-phalanx-proximal', 'index-finger-phalanx-intermediate', 'index-finger-phalanx-distal'];
const segPt = new THREE.Vector3(), segAB = new THREE.Vector3(), segBest = new THREE.Vector3();
const PRESS_HOLD_MS = 400, REACQUIRE_MS = 350, SHOT_REST_MS = 1000;   // (hold the thumb down ~0.4 s to fire)
let lastShotAt = 0;
function thumbPress(h, ring) {
  const t = jointPos(h, 'thumb-tip'), chain = INDEX_CHAIN.map((n) => jointPos(h, n));
  if (!t || chain.some((c) => !c)) { h.pinch = false; h.pinchJ = false; h.lost = true; return; }
  if (h.lost) { h.lost = false; h.seenAt = performance.now(); h.pinchJ = false; }
  let d = Infinity;
  for (let i = 0; i < chain.length - 1; i++) {
    segAB.copy(chain[i + 1]).sub(chain[i]);
    const umax = i === chain.length - 2 ? 0.5 : 1;          // (stops halfway along the middle bone, short of the fingertip)
    const u = THREE.MathUtils.clamp(segPt.copy(t).sub(chain[i]).dot(segAB) / segAB.lengthSq(), 0, umax);
    segPt.copy(chain[i]).addScaledVector(segAB, u);
    const di = t.distanceTo(segPt);
    if (di < d) { d = di; segBest.copy(segPt); }
  }
  const tipGap = jointPos(h, 'index-finger-tip'); const pinching = tipGap && t.distanceTo(tipGap) < 0.025;   // thumb on the fingertip = a pinch
  const on = window.__thumbOn || THUMB_ON, off = window.__thumbOff || THUMB_OFF;
  if (d < on && !pinching) h.pinchJ = true; else if (d > off || pinching) h.pinchJ = false;
  h.pinch = !!h.pinchJ;
  h.thumbGap = d;
  if (d < 0.07) {
    ring.visible = true;
    ring.position.copy(segBest).lerp(t, 0.5);
    ring.lookAt(headWorld());
    // pressing: the ring shrinks and turns from copper to green as the shot charges (~0.1 s)
    const c = h.pinch ? (h.charge || (h.fired ? 1 : 0)) : 0;
    ring.scale.setScalar(h.pinch ? 1.0 - 0.3 * c : 0.8 + (d - on) * 10);
    ring.material.color.setHex(h.pinch && c >= 1 ? 0x9fcb92 : 0xa56233).lerp(new THREE.Color(0x9fcb92), h.pinch ? c * 0.8 : 0);
    ring.material.opacity = h.pinch ? 1 : Math.max(0.25, 1 - (d - on) / 0.042);
  }
}

// ------------------------------------------------------------------ the phaser's beam: an arc
// The beam leaves the emitter angled a little below the barrel and curves down like a thrown ball, so the floor
// in front of you is easy to reach and far floors still are (about 60 m on the level, more from a balcony).
// It's traced in short steps (longer as it goes), each step checked against the building.
const ARC_N = 56, ARC_SPEED = 24, ARC_G = 9.8;
const beamMat = new THREE.MeshBasicMaterial({ color: 0xf0e2d3, transparent: true, opacity: 0.85, depthTest: false,
                                              blending: THREE.AdditiveBlending, toneMapped: false });
const arcMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.0018, 0.0018, 1, 6, 1, true).rotateX(Math.PI / 2).translate(0, 0, -0.5), beamMat, ARC_N);
arcMesh.frustumCulled = false; arcMesh.renderOrder = 999; arcMesh.visible = false; arcMesh.count = 0;
scene.add(arcMesh);
const arcV = new THREE.Vector3(), arcP = new THREE.Vector3(), arcD = new THREE.Vector3(), arcM = new THREE.Matrix4(),
      arcQ = new THREE.Quaternion(), arcS = new THREE.Vector3(), arcZ = new THREE.Vector3(0, 0, -1);
function traceArc(origin, dir) {
  const pts = [origin.clone()];
  let hit = null;
  arcP.copy(origin); arcV.copy(dir).multiplyScalar(ARC_SPEED);
  let dt = 0.012;
  for (let i = 0; i < ARC_N && !hit; i++) {
    const next = arcP.clone().addScaledVector(arcV, dt); next.y -= 0.5 * ARC_G * dt * dt;
    arcV.y -= ARC_G * dt;
    arcD.copy(next).sub(arcP); const len = arcD.length(); arcD.divideScalar(len);
    raycaster.set(arcP, arcD); raycaster.far = len;
    hit = raycaster.intersectObjects(state.colliders, false)[0] || null;
    raycaster.far = Infinity;
    if (hit) pts.push(hit.point.clone()); else { pts.push(next); arcP.copy(next); }
    dt *= 1.09;
  }
  return { pts, hit };
}
function drawArc(pts, color) {
  arcMesh.count = pts.length - 1;
  for (let i = 0; i < pts.length - 1; i++) {
    arcD.copy(pts[i + 1]).sub(pts[i]); const len = Math.max(1e-4, arcD.length());
    arcQ.setFromUnitVectors(arcZ, arcD.divideScalar(len));
    arcM.compose(pts[i], arcQ, arcS.set(1, 1, len));
    arcMesh.setMatrixAt(i, arcM);
  }
  arcMesh.instanceMatrix.needsUpdate = true;
  beamMat.color.setHex(color);
  arcMesh.visible = true;
}
function aimArc(h) {
  if (game.on) return aimGame(h);
  if (h.frozen) {                                            // (pressing / shot in flight: the aim taken at the press)
    const f = h.frozen;
    h.door = f.door; h.target = f.target; h.arcPts = f.pts;
    drawArc(f.pts, f.col);
    h.laser.visible = true; h.laser.scale.z = 1e-4;
    marker.material.color.setHex(f.col); marker.visible = !!f.hit;
    if (f.hit) marker.position.copy(f.hit).add(new THREE.Vector3(0, 0.02, 0));
    return;
  }
  const tip = phaser.userData.tip.getWorldPosition(new THREE.Vector3());
  const a = PHASER_SET.beamDown * Math.PI / 180;
  const dir = new THREE.Vector3(0, -Math.sin(a), -Math.cos(a)).applyQuaternion(phaser.getWorldQuaternion(tmpQ));
  const { pts, hit } = traceArc(tip, dir);
  let ok = false;
  h.door = hit && hit.object.userData.doorLeaf !== undefined ? hit.object.userData.doorLeaf : undefined;
  if (hit && hit.face && h.door === undefined) ok = Math.abs(hit.face.normal.clone().transformDirection(hit.object.matrixWorld).y) > 0.7;
  h.target = ok ? hit.point.clone() : null;
  h.arcPts = pts;
  const col = h.door !== undefined ? 0xa56233 : ok ? 0x9fcb92 : hit ? 0xf0a595 : 0xf0e2d3;
  h.lastAim = { pts, door: h.door, target: h.target, col, hit: hit ? hit.point.clone() : null };
  drawArc(pts, col);
  h.laser.visible = true; h.laser.scale.z = 1e-4;           // (the straight beam stays out of sight)
  marker.material.color.setHex(col); marker.visible = !!hit;
  if (hit) marker.position.copy(hit.point).add(new THREE.Vector3(0, 0.02, 0));
}

// ------------------------------------------------------------------ the shot: a slow-motion bolt along the arc
// Jumping or opening a door fires a glowing bolt that travels the arc in slow motion (about half a second to a
// second); you jump (or the door opens) when it lands, with a small flash.
const boltMat = (o) => new THREE.MeshBasicMaterial({ color: 0xfff0d2, transparent: true, opacity: o, depthTest: false,
                                                    blending: THREE.AdditiveBlending, toneMapped: false });
const bolt = new THREE.Group();
const boltParts = [0, 1, 2, 3, 4, 5].map((i) => {
  const m = new THREE.Mesh(new THREE.SphereGeometry(i === 0 ? 0.022 : 0.016 * (1 - i * 0.13), 12, 8), boltMat(i === 0 ? 1 : 0.7 - i * 0.11));
  m.renderOrder = 1001; bolt.add(m); return m;
});
bolt.visible = false; scene.add(bolt);
const flash = new THREE.Mesh(new THREE.RingGeometry(0.05, 0.09, 40).rotateX(-Math.PI / 2), boltMat(1));
flash.renderOrder = 1001; flash.visible = false; scene.add(flash);
const shot = { on: false, pts: [], cum: [], total: 0, t: 0, dur: 0, done: null, flashT: -1 };
function shoot(h, done, jump = false) {
  if (shot.on) return;
  shot.jump = jump;
  const pts = h === phaserHand && h.shotPts && h.shotPts.length > 1 ? h.shotPts : null;
  if (!pts) { done(); return; }                              // (no arc to show: act at once)
  shot.pts = pts.map((p) => p.clone()); shot.cum = [0];
  for (let i = 1; i < shot.pts.length; i++) shot.cum.push(shot.cum[i - 1] + shot.pts[i].distanceTo(shot.pts[i - 1]));
  shot.total = shot.cum[shot.cum.length - 1];
  shot.dur = Math.min(1.1, 0.5 + shot.total * 0.025);
  shot.t = 0; shot.done = done; shot.on = true; bolt.visible = true;
  sfx.whoosh(shot.dur);
}
function shotPoint(d, out) {
  d = THREE.MathUtils.clamp(d, 0, shot.total);
  let i = 1; while (i < shot.cum.length - 1 && shot.cum[i] < d) i++;
  const seg = shot.cum[i] - shot.cum[i - 1] || 1;
  return out.copy(shot.pts[i - 1]).lerp(shot.pts[i], (d - shot.cum[i - 1]) / seg);
}
const shotTmp = new THREE.Vector3();
function updateShot(dt) {
  if (shot.flashT >= 0) {
    shot.flashT += dt;
    const k = shot.flashT / 0.35;
    if (k >= 1) { flash.visible = false; shot.flashT = -1; }
    else { flash.scale.setScalar(1 + k * 4); flash.material.opacity = 1 - k; }
  }
  if (!shot.on) return;
  shot.t += dt;
  const u = Math.min(1, shot.t / shot.dur);
  const e = u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;       // slow start, quick middle, slow landing
  const d = e * shot.total;
  boltParts.forEach((m, i) => { shotPoint(d - i * 0.12, m.position); m.visible = d - i * 0.12 > 0 || i === 0; });
  if (u >= 1) {
    shot.on = false; bolt.visible = false;
    flash.position.copy(shot.pts[shot.pts.length - 1]).add(shotTmp.set(0, 0.03, 0));
    flash.scale.setScalar(1); flash.material.opacity = 1; flash.visible = true; shot.flashT = 0;
    const f = shot.done; shot.done = null; f && f();
  }
}

// ------------------------------------------------------------------ phaser feel: glow, sounds, landing
// While you press, the emitter glows and hums (louder and higher as it charges); the shot leaves with a soft
// whoosh; on a jump the view dips briefly to dark just before you land and opens again (the blink makes the
// jump comfortable), a ripple spreads across the floor from your feet and there's a soft landing thump.
// The sounds are made on the spot (no sound files).
const sfx = (() => {
  let hum = null, noise = null;
  const ctx = () => { audioCtx = audioCtx || new AudioContext(); if (audioCtx.state === 'suspended') audioCtx.resume(); return audioCtx; };
  const noiseBuf = (a) => {
    if (noise) return noise;
    noise = a.createBuffer(1, a.sampleRate, a.sampleRate);
    const d = noise.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    return noise;
  };
  return {
    charge(k) {                                              // k 0..1 (0 = quiet)
      try {
        if (!hum && k <= 0) return;
        const a = ctx();
        if (!hum) {
          const o = a.createOscillator(), o2 = a.createOscillator(), f = a.createBiquadFilter(), g = a.createGain();
          o.type = 'sawtooth'; o2.type = 'sine'; f.type = 'lowpass'; f.frequency.value = 700; g.gain.value = 0;
          o.connect(f); o2.connect(f); f.connect(g).connect(a.destination); o.start(); o2.start();
          hum = { o, o2, g, f };
        }
        const t = a.currentTime;
        hum.g.gain.setTargetAtTime(k > 0 ? 0.025 + 0.035 * k : 0, t, 0.03);
        hum.o.frequency.setTargetAtTime(110 + 150 * k, t, 0.04); hum.o2.frequency.setTargetAtTime(220 + 300 * k, t, 0.04);
        hum.f.frequency.setTargetAtTime(500 + 1500 * k, t, 0.05);
      } catch (e) { /* no sound */ }
    },
    whoosh(dur) {
      try {
        const a = ctx(), t = a.currentTime, s = a.createBufferSource(), f = a.createBiquadFilter(), g = a.createGain();
        s.buffer = noiseBuf(a); f.type = 'bandpass'; f.Q.value = 1.4;
        f.frequency.setValueAtTime(2600, t); f.frequency.exponentialRampToValueAtTime(380, t + dur);
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.09, t + 0.06); g.gain.exponentialRampToValueAtTime(0.0001, t + dur + 0.1);
        s.connect(f).connect(g).connect(a.destination); s.start(t); s.stop(t + dur + 0.15);
      } catch (e) { /* no sound */ }
    },
    land() {
      try {
        const a = ctx(), t = a.currentTime;
        const o = a.createOscillator(), g = a.createGain();
        o.frequency.setValueAtTime(130, t); o.frequency.exponentialRampToValueAtTime(48, t + 0.22);
        g.gain.setValueAtTime(0.16, t); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
        o.connect(g).connect(a.destination); o.start(t); o.stop(t + 0.32);
        const c = a.createOscillator(), cg = a.createGain();
        c.type = 'sine'; c.frequency.setValueAtTime(1320, t + 0.02);
        cg.gain.setValueAtTime(0.0001, t); cg.gain.exponentialRampToValueAtTime(0.03, t + 0.04); cg.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
        c.connect(cg).connect(a.destination); c.start(t); c.stop(t + 0.55);
      } catch (e) { /* no sound */ }
    },
    cabinet(what, opening) {                                 // a drawer's soft rumble on its runners / a hinge's click
      try {
        const a = ctx(), t = a.currentTime;
        if (what === 'drawer') {
          const s = a.createBufferSource(), f = a.createBiquadFilter(), g = a.createGain();
          s.buffer = noiseBuf(a); f.type = 'lowpass'; f.frequency.value = opening ? 900 : 700;
          g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.05, t + 0.08); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
          s.connect(f).connect(g).connect(a.destination); s.start(t); s.stop(t + 0.55);
        }
        const o = a.createOscillator(), g2 = a.createGain(), at = t + (what === 'drawer' && !opening ? 0.45 : 0.02);
        o.type = 'triangle'; o.frequency.setValueAtTime(opening ? 520 : 300, at); o.frequency.exponentialRampToValueAtTime(opening ? 380 : 160, at + 0.08);
        g2.gain.setValueAtTime(0.0001, at); g2.gain.exponentialRampToValueAtTime(0.06, at + 0.01); g2.gain.exponentialRampToValueAtTime(0.0001, at + 0.12);
        o.connect(g2).connect(a.destination); o.start(at); o.stop(at + 0.14);
      } catch (e) { /* no sound */ }
    },
  };
})();
// the glow at the emitter
const glowTex = (() => {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const x = c.getContext('2d'), gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,250,235,1)'); gr.addColorStop(0.25, 'rgba(200,240,190,0.7)'); gr.addColorStop(1, 'rgba(159,203,146,0)');
  x.fillStyle = gr; x.fillRect(0, 0, 64, 64);
  return new THREE.CanvasTexture(c);
})();
const tipGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTex, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false, opacity: 0 }));
tipGlow.visible = false; tipGlow.renderOrder = 1002;
phaser.userData.tip.add(tipGlow);
// the ripple on the floor where you land (two rings, one just after the other)
const rippleMat = () => new THREE.ShaderMaterial({
  uniforms: { k: { value: 0 } },
  vertexShader: `varying vec2 vP; void main() { vP = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: `uniform float k; varying vec2 vP;
    void main() { float r = length(vP); float band = smoothstep(0.75, 0.97, r) * (1.0 - smoothstep(0.97, 1.0, r));
                  gl_FragColor = vec4(vec3(0.62, 0.80, 0.57) * band * (1.0 - k) * (1.0 - k) * 0.9, 1.0); }`,
  transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false,
});
const ripples = [0, 1].map(() => {
  const m = new THREE.Mesh(new THREE.CircleGeometry(1, 64).rotateX(-Math.PI / 2), rippleMat());
  m.visible = false; m.renderOrder = 997; m.frustumCulled = false; scene.add(m); return { m, t: -1 };
});
// the blink: a dark shell just around your eyes
const blinkMesh = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 12), new THREE.MeshBasicMaterial({ color: 0x0b0806, side: THREE.BackSide, transparent: true, opacity: 0, depthTest: false, depthWrite: false, toneMapped: false }));
blinkMesh.renderOrder = 3000; blinkMesh.visible = false; blinkMesh.frustumCulled = false; camera.add(blinkMesh);
const juice = { blink: 0, hummed: false, at: new THREE.Vector3() };
function arrive(p) {
  juice.at.copy(p);
  ripples[0].t = 0; ripples[1].t = -0.14;
  juice.blink = Math.max(juice.blink, 0.85);
  sfx.land();
}
function updateJuice(dt) {
  // the glow and the hum while pressing
  const h = phaserHand, k = h && phaser.visible && !shot.on ? (h.charge || 0) : 0;
  tipGlow.visible = k > 0.01;
  if (tipGlow.visible) {
    const pulse = 1 + 0.12 * Math.sin(state.time * 30);
    tipGlow.scale.setScalar((0.018 + 0.05 * k) * pulse); tipGlow.material.opacity = 0.35 + 0.65 * k;
  }
  if (k > 0.01 || juice.hummed) { sfx.charge(k); juice.hummed = k > 0.01; }
  // dip to dark over the last bit of a jump's flight, then open again after you land
  let b = 0;
  if (shot.on && shot.jump) { const u = shot.t / shot.dur; b = THREE.MathUtils.clamp((u - 0.8) / 0.2, 0, 1) * 0.85; }
  juice.blink = Math.max(0, juice.blink - dt / 0.28);
  b = Math.max(b, juice.blink);
  blinkMesh.visible = b > 0.005; blinkMesh.material.opacity = b;
  for (const r of ripples) {
    if (r.t < -0.5) continue;
    r.t += dt;
    if (r.t < 0) { r.m.visible = false; continue; }
    const u = r.t / 0.9;
    if (u >= 1) { r.m.visible = false; r.t = -1; continue; }
    r.m.visible = true; r.m.position.copy(juice.at).y += 0.015;
    r.m.scale.setScalar(0.25 + 1.45 * (1 - Math.pow(1 - u, 2)));
    r.m.material.uniforms.k.value = u;
  }
}

function aimLaser(h) {
  if (h === phaserHand && phaser.visible) return aimArc(h);
  aimRay(h);
  raycaster.far = 150;                                   // (big sites: reach the ground from a balcony or a roof)
  const hit = raycaster.intersectObjects(state.colliders, false)[0];
  raycaster.far = Infinity;
  let ok = false;
  h.door = hit && hit.object.userData.doorLeaf !== undefined ? hit.object.userData.doorLeaf : undefined;
  if (hit && hit.face && h.door === undefined) ok = Math.abs(hit.face.normal.clone().transformDirection(hit.object.matrixWorld).y) > 0.7;
  h.target = ok ? hit.point.clone() : null;
  const col = h.door !== undefined ? 0xa56233 : ok ? 0x9fcb92 : hit ? 0xf0a595 : 0xf0e2d3;   // copper on a door: pinch to open
  h.laser.material.color.setHex(col); h.laser.visible = true; h.laser.scale.z = h.laser.userData.len = hit ? hit.distance : 12;
  marker.material.color.setHex(col); marker.visible = !!hit;
  if (hit) marker.position.copy(hit.point).add(new THREE.Vector3(0, 0.02, 0));
}

// ------------------------------------------------------------------ a life-size person, for scale
// "Show a person" stands a plain 1.80 m figure (5'11") on the floor about 2 m in front of you, facing you, with
// its height written above it; press again to take it away. Lit by the sun and sky like the plants.
const personMat = new THREE.ShaderMaterial({
  uniforms: shared,
  vertexShader: `varying vec3 vNormal; varying vec3 vWorld;
    void main() { vec4 w = modelMatrix * vec4(position, 1.0); vWorld = w.xyz; vNormal = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * w; }`,
  fragmentShader: /* glsl */`
    ${common}
    uniform vec3 sunDir, sunColor, skyAmbient, wb; uniform float exposure;
    varying vec3 vNormal; varying vec3 vWorld;
    ${shadowGLSL}
    void main() {
      vec3 n = normalize(vNormal);
      float use; float vis = liveSun(vWorld, n * 0.03, use); vis = mix(1.0, vis, use);
      vec3 E = sunColor * max(dot(n, sunDir), 0.0) * 0.8 * vis + skyAmbient * 3.14159 * (0.55 + 0.45 * n.y) + vec3(0.04);
      gl_FragColor = vec4(finish(vec3(0.78, 0.76, 0.73) * E / 3.14159, exposure, wb), 1.0);
    }`,
});
const person = new THREE.Group();
{
  const part = (geo, x, y, z, rz = 0) => { const m = new THREE.Mesh(geo, personMat); m.position.set(x, y, z); m.rotation.z = rz; person.add(m); };
  const cap = (r, len) => new THREE.CapsuleGeometry(r, len, 6, 12);
  part(new THREE.SphereGeometry(0.105, 20, 14), 0, 1.68, 0);              // head (top at 1.80 m)
  part(cap(0.05, 0.06), 0, 1.53, 0);                                      // neck
  part(cap(0.16, 0.42), 0, 1.22, 0);                                      // chest and belly
  part(cap(0.15, 0.08), 0, 0.93, 0);                                      // hips
  for (const sx of [-1, 1]) {
    part(cap(0.065, 0.36), sx * 0.11, 0.62, 0);                           // thighs
    part(cap(0.055, 0.36), sx * 0.11, 0.26, 0);                           // shins
    part(new THREE.BoxGeometry(0.1, 0.06, 0.24), sx * 0.11, 0.03, 0.05);  // feet
    part(cap(0.05, 0.26), sx * 0.235, 1.27, 0, sx * 0.12);                // upper arms
    part(cap(0.042, 0.26), sx * 0.27, 0.95, 0.02, sx * 0.05);            // forearms
  }
  const c = document.createElement('canvas'); c.width = 256; c.height = 64;
  const x = c.getContext('2d');
  x.fillStyle = 'rgba(36,25,18,0.85)'; x.beginPath(); x.roundRect(2, 2, 252, 60, 30); x.fill();
  x.strokeStyle = C.copper; x.lineWidth = 3; x.stroke();
  x.fillStyle = C.cream; x.font = `600 28px ${BODY}`; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText('1.80 m  ·  5′11″', 128, 34);
  const tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false, toneMapped: false }));
  tag.material.map.colorSpace = THREE.SRGBColorSpace;
  tag.scale.set(0.36, 0.09, 1); tag.position.y = 1.98; person.add(tag);
}
person.visible = false; scene.add(person);
function togglePerson() {
  if (person.visible) { person.visible = false; showToast('Person removed'); return; }
  const h = headWorld(), f = camera.getWorldDirection(new THREE.Vector3()); f.y = 0;
  if (f.lengthSq() < 1e-4) f.set(0, 0, -1); f.normalize();
  // the farthest clear spot up to 2.2 m ahead (not through a wall), on the floor there
  let d = 2.2;
  const base = renderer.xr.isPresenting ? rig.position.y : h.y - 1.6;      // (where your feet are)
  raycaster.set(new THREE.Vector3(h.x, base + 1.0, h.z), f); raycaster.far = 2.6;
  const wall = raycaster.intersectObjects(state.colliders, false)[0]; raycaster.far = Infinity;
  if (wall) d = Math.max(0.8, wall.distance - 0.4);
  const at = new THREE.Vector3(h.x, 0, h.z).addScaledVector(f, d);
  const fy = floorBelow(at.x, base + 1.2, at.z);
  at.y = fy !== null && Math.abs(fy - base) < 1.2 ? fy : base;
  person.position.copy(at); person.rotation.y = Math.atan2(-f.x, -f.z);
  person.visible = true; sunShadowDirty = true; showToast('Person: 1.80 m tall');
}

// ------------------------------------------------------------------ your reflection: a floating robot
// You don't see yourself, but glass does: in a window or glass wall near you, your reflection is a small floating
// robot (an original design): a cylinder body with a dome, a glowing sensor band where your eyes are, a hover glow
// under it and two slim arms that follow your controllers or hands. It's drawn mirrored behind the glass, only
// within the glass you're looking at (walls and frames in front of it hide it, as they would a real reflection).
const robotFade = { value: 0 };
const robotClip = [0, 1, 2, 3, 4].map(() => new THREE.Plane());
const robotMat = (hex, opts = {}) => new THREE.ShaderMaterial({
  uniforms: { ...shared, col: { value: new THREE.Color(hex) }, glow: { value: opts.glow || 0 }, fade: robotFade, metal: { value: opts.metal ?? 0.6 } },
  clipping: true, clippingPlanes: robotClip, transparent: true, depthWrite: false,
  vertexShader: /* glsl */`
    #include <clipping_planes_pars_vertex>
    varying vec3 vN; varying vec3 vW;
    void main() {
      vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal);
      vec4 mvPosition = viewMatrix * w;
      #include <clipping_planes_vertex>
      gl_Position = projectionMatrix * mvPosition;
    }`,
  fragmentShader: /* glsl */`
    #include <clipping_planes_pars_fragment>
    ${common}
    uniform vec3 col, sunDir, sunColor, skyAmbient, wb; uniform float exposure, glow, fade, metal; varying vec3 vN; varying vec3 vW;
    void main() {
      #include <clipping_planes_fragment>
      vec3 n = normalize(vN), v = normalize(cameraPosition - vW);
      if (!gl_FrontFacing) n = -n;
      vec3 c;
      if (glow > 0.0) c = col * glow;
      else {
        float wrap = clamp(dot(n, sunDir) * 0.5 + 0.5, 0.0, 1.0);
        vec3 E = sunColor * wrap * 0.45 + skyAmbient * 3.14159 * (0.75 + 0.25 * n.y) + vec3(0.15);
        vec3 r = reflect(-v, n);
        float spec = pow(max(dot(r, normalize(sunDir + vec3(0.0, 0.4, 0.0))), 0.0), 40.0) * metal;
        float sky = smoothstep(-0.2, 0.8, r.y);                                   // (polished: the sky above, the floor below)
        c = col * E / 3.14159 * (1.0 - 0.35 * metal) + metal * 0.35 * mix(vec3(0.06), skyAmbient * 3.14159 + vec3(0.1), sky) * col
            + sunColor * spec * 0.25 + col * pow(1.0 - max(dot(n, v), 0.0), 3.0) * 0.25;
      }
      gl_FragColor = vec4(finish(c, exposure, wb), fade);
    }`,
});
const robot = (() => {
  const g = new THREE.Group();
  g.matrixAutoUpdate = false;
  const shell = robotMat(0xdcdfe2, { metal: 0.7 }), dark = robotMat(0x3b3f45, { metal: 0.4 }), copper = robotMat(0xb8743f, { metal: 0.8 }),
        eye = robotMat(0x9fe8c4, { glow: 2.2 }), hover = robotMat(0x9fd8ff, { glow: 1.6 });
  const add = (geo, mat, x = 0, y = 0, z = 0, parent = g) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.renderOrder = 20; m.frustumCulled = false; parent.add(m); return m; };
  // the head (at your eyes) turns and tilts with you; the body below it only turns, and bobs as it hovers
  const body = new THREE.Group(); g.add(body);
  add(new THREE.CylinderGeometry(0.15, 0.17, 0.36, 40), shell, 0, -0.28, 0, body);              // the body
  add(new THREE.CylinderGeometry(0.172, 0.172, 0.03, 40), copper, 0, -0.13, 0, body);           // a copper band
  add(new THREE.CylinderGeometry(0.172, 0.172, 0.018, 40), dark, 0, -0.40, 0, body);
  add(new THREE.SphereGeometry(0.17, 40, 12, 0, Math.PI * 2, Math.PI / 2, Math.PI / 2), shell, 0, -0.46, 0, body);   // rounded bottom
  add(new THREE.CylinderGeometry(0.05, 0.07, 0.03, 24), dark, 0, -0.635, 0, body);              // the hover emitter
  const glowDisc = add(new THREE.CircleGeometry(0.055, 24).rotateX(Math.PI / 2), hover, 0, -0.651, 0, body);
  const cone = add(new THREE.ConeGeometry(0.16, 0.3, 24, 1, true).translate(0, -0.15, 0).rotateX(Math.PI), robotMat(0x9fd8ff, { glow: 0.35 }), 0, -0.69, 0, body);
  cone.position.y = -0.80;
  const head = new THREE.Group(); head.position.y = -0.02; g.add(head);
  add(new THREE.CylinderGeometry(0.15, 0.15, 0.13, 40), shell, 0, 0, 0, head);
  add(new THREE.SphereGeometry(0.15, 40, 16, 0, Math.PI * 2, 0, Math.PI / 2), shell, 0, 0.065, 0, head);   // the dome
  add(new THREE.CylinderGeometry(0.152, 0.152, 0.045, 40, 1, true, Math.PI * 0.62, Math.PI * 0.76), dark, 0, 0.01, 0, head);   // the visor
  add(new THREE.CylinderGeometry(0.154, 0.154, 0.016, 40, 1, true, Math.PI * 0.68, Math.PI * 0.64), eye, 0, 0.01, 0, head);   // its glowing slit
  add(new THREE.CylinderGeometry(0.006, 0.006, 0.09, 8), dark, 0.06, 0.2, -0.02, head);       // a little antenna
  add(new THREE.SphereGeometry(0.014, 12, 8), copper, 0.06, 0.25, -0.02, head);
  // arms: shoulder on each side, a slim rod to a three-fingered gripper (pointed at the hand, if it's near)
  const arms = [-1, 1].map((side) => {
    const shoulder = new THREE.Group(); shoulder.position.set(side * 0.175, -0.21, 0); body.add(shoulder);
    add(new THREE.SphereGeometry(0.035, 16, 12), copper, 0, 0, 0, shoulder);
    const rod = add(new THREE.CylinderGeometry(0.014, 0.012, 1, 10).translate(0, -0.5, 0), dark, 0, 0, 0, shoulder);
    const hand = new THREE.Group(); shoulder.add(hand);
    add(new THREE.SphereGeometry(0.026, 14, 10), shell, 0, 0, 0, hand);
    for (let f = 0; f < 3; f++) {
      const finger = add(new THREE.CylinderGeometry(0.006, 0.004, 0.05, 6).translate(0, -0.025, 0), dark, 0, -0.012, 0, hand);
      finger.rotation.set(0.35, 0, 0); finger.rotation.order = 'YXZ'; finger.rotation.y = f * Math.PI * 2 / 3;
    }
    return { side, shoulder, rod, hand, rest: new THREE.Vector3(side * 0.21, -0.55, -0.06) };
  });
  return { g, body, head, arms, glowDisc, cone, yaw: 0, t: 0 };
})();
robot.g.visible = false;
scene.add(robot.g);

// Glass panes, from the package: the flat vertical glass, grouped by plane, each triangle kept as a rectangle on it
let glassPlanes = [];
// (by name: Archicad's see-through "air space", headroom, water or lamp-bulb surfaces, or a half-transparent sink,
// aren't windows)
const isRealGlass = (m) => /glass|glaz|mirror|vitr|window|pane/i.test(m.name || '') && !/bulb|lamp|air ?space|headroom|water/i.test(m.name || '');
function collectGlass(list) {          // list of { geo, matrix } for the glass surfaces
  const planes = new Map(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), n = new THREE.Vector3();
  for (const { geo, matrix, index } of list) {
    const pos = geo.attributes.position, idx = index || (geo.index && geo.index.array);
    const count = idx ? idx.length : pos.count;
    for (let t = 0; t + 2 < count; t += 3) {
      const i0 = idx ? idx[t] : t, i1 = idx ? idx[t + 1] : t + 1, i2 = idx ? idx[t + 2] : t + 2;
      a.fromBufferAttribute(pos, i0).applyMatrix4(matrix); b.fromBufferAttribute(pos, i1).applyMatrix4(matrix); c.fromBufferAttribute(pos, i2).applyMatrix4(matrix);
      n.subVectors(b, a).cross(c.clone().sub(a));
      const area = n.length() / 2;
      if (area < 0.02) continue;
      n.normalize();
      if (Math.abs(n.y) > 0.3) continue;                                   // (vertical glass only)
      n.y = 0; n.normalize();
      if (n.x < -1e-3 || (Math.abs(n.x) <= 1e-3 && n.z < 0)) n.negate();
      const d = n.dot(a);
      const key = Math.round(Math.atan2(n.z, n.x) / 0.02) + ',' + Math.round(d / 0.04);
      let p = planes.get(key);
      if (!p) { p = { n: n.clone(), d, u: new THREE.Vector3(-n.z, 0, n.x), rects: [], area: 0 }; planes.set(key, p); }
      const us = [a, b, c].map((q) => q.dot(p.u));
      p.rects.push([Math.min(...us), Math.max(...us), Math.min(a.y, b.y, c.y), Math.max(a.y, b.y, c.y)]);
      p.area += area;
    }
  }
  glassPlanes = [...planes.values()].filter((p) => p.area > 0.15);
  for (const p of glassPlanes) {
    p.box = p.rects.reduce((r, x) => [Math.min(r[0], x[0]), Math.max(r[1], x[1]), Math.min(r[2], x[2]), Math.max(r[3], x[3])], [Infinity, -Infinity, Infinity, -Infinity]);
  }
  report('vr', `glass for reflections: ${glassPlanes.length} planes`);
}

const robotPose = new THREE.Matrix4(), robotRefl = new THREE.Matrix4(), robotQ = new THREE.Quaternion(), robotE = new THREE.Euler(0, 0, 0, 'YXZ');
let robotPlane = null, robotPickT = 0;
function pickGlass(head, fwd) {
  let best = null, bestD = Infinity;
  const mU0 = -0.35, mU1 = 0.35, mY0 = head.y - 0.95, mY1 = head.y + 0.3;
  for (const p of glassPlanes) {
    const dist = p.n.dot(head) - p.d;
    if (Math.abs(dist) < 0.12 || Math.abs(dist) > 6 || Math.abs(dist) > bestD) continue;
    const hu = head.dot(p.u), b = p.box;
    if (hu + mU1 < b[0] || hu + mU0 > b[1] || mY1 < b[2] || mY0 > b[3]) continue;
    // the reflection is in front of you (more or less where you look)
    const m = new THREE.Vector3().copy(head).addScaledVector(p.n, -2 * dist).sub(head).normalize();
    if (m.dot(fwd) < 0.2) continue;
    // and lands on some glass
    const rect = [Infinity, -Infinity, Infinity, -Infinity];
    let hit = false;
    for (const r of p.rects) {
      if (r[1] < hu + mU0 || r[0] > hu + mU1 || r[3] < mY0 || r[2] > mY1) continue;
      hit = true; rect[0] = Math.min(rect[0], r[0]); rect[1] = Math.max(rect[1], r[1]); rect[2] = Math.min(rect[2], r[2]); rect[3] = Math.max(rect[3], r[3]);
    }
    if (!hit) continue;
    best = { p, dist, rect }; bestD = Math.abs(dist);
  }
  return best;
}
function updateRobot(dt, head) {
  if (!glassPlanes.length || !state.ready) { robot.g.visible = false; return; }
  const fwd = camera.getWorldDirection(new THREE.Vector3());
  robotPickT -= dt;
  if (robotPickT <= 0) { robotPickT = 0.15; robotPlane = pickGlass(head, fwd); }
  if (!robotPlane) { robot.g.visible = false; robotFade.value = 0; return; }
  robotFade.value += (0.55 - robotFade.value) * Math.min(1, dt * 5);      // (fades in as it appears)
  robot.g.visible = true;
  robot.t += dt;
  // the pose: at your head, the body turning (smoothly) with you, the head turning and tilting exactly
  camera.getWorldQuaternion(robotQ); robotE.setFromQuaternion(robotQ, 'YXZ');
  let dy = robotE.y - robot.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy));
  robot.yaw += dy * Math.min(1, dt * 4);
  robotPose.compose(head, new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), robot.yaw), new THREE.Vector3(1, 1, 1));
  robot.head.rotation.set(THREE.MathUtils.clamp(robotE.x, -0.6, 0.5), robotE.y - robot.yaw, 0, 'YXZ');
  robot.body.position.y = Math.sin(robot.t * 2.1) * 0.012;                // (hovering)
  robot.glowDisc.material.uniforms.glow.value = 1.4 + 0.3 * Math.sin(robot.t * 9);
  // arms reach for your controllers or hands (if they're in front of you), else hang at the sides
  const inv = new THREE.Matrix4().copy(robotPose).invert();
  for (const arm of robot.arms) {
    const h = hands.find((x) => x.source && (x.source.handedness === 'left' ? -1 : 1) === arm.side && (x.grip.visible || x.hand.visible));
    let target = arm.rest.clone();
    if (h && renderer.xr.isPresenting) {
      const w = (h.source.hand ? (jointPos(h, 'wrist') || h.grip.getWorldPosition(new THREE.Vector3())) : h.grip.getWorldPosition(new THREE.Vector3()));
      target = w.applyMatrix4(inv);
    }
    const s = arm.shoulder.position, local = target.clone().sub(new THREE.Vector3(s.x, s.y + robot.body.position.y, s.z));
    const len = THREE.MathUtils.clamp(local.length(), 0.12, 0.62);
    local.setLength(len);
    arm.shoulder.quaternion.setFromUnitVectors(new THREE.Vector3(0, -1, 0), local.clone().normalize());
    arm.rod.scale.set(1, len - 0.03, 1);
    arm.hand.position.set(0, -len, 0);
  }
  // mirror it in the glass: reflect across the plane n.x = d
  const { p, rect } = robotPlane, n = p.n, d = p.d;
  robotRefl.set(1 - 2 * n.x * n.x, -2 * n.x * n.y, -2 * n.x * n.z, 2 * d * n.x,
                -2 * n.y * n.x, 1 - 2 * n.y * n.y, -2 * n.y * n.z, 2 * d * n.y,
                -2 * n.z * n.x, -2 * n.z * n.y, 1 - 2 * n.z * n.z, 2 * d * n.z,
                0, 0, 0, 1);
  robot.g.matrix.multiplyMatrices(robotRefl, robotPose);
  robot.g.matrixWorldNeedsUpdate = true;
  // only within that glass: behind its plane (your side's mirror image) and inside the glass round the reflection
  const side = Math.sign(robotPlane.dist) || 1;
  robotClip[0].setFromNormalAndCoplanarPoint(n.clone().multiplyScalar(-side), n.clone().multiplyScalar(d));   // (keeps what's behind the glass)
  robotClip[1].set(p.u.clone(), -(rect[0] - 0.002));
  robotClip[2].set(p.u.clone().negate(), rect[1] + 0.002);
  robotClip[3].set(new THREE.Vector3(0, 1, 0), -(rect[2] - 0.002));
  robotClip[4].set(new THREE.Vector3(0, -1, 0), rect[3] + 0.002);
}

// ------------------------------------------------------------------ game: Dust Bunny Blaster
// "Play: Dust Bunnies" on the tray: for 60 seconds, fluffy dust bunnies with googly eyes (some in hard hats,
// now and then a golden one worth 5) hop around the floors near you. The phaser turns into a blaster: a straight
// pink beam, and every press fires (no jumping while you play). A hit pops the bunny in a burst of confetti with
// a squeak and a speech bubble; the score and time float above your view, and at the end you get a rank.
// On the laptop: G starts / stops it and a click shoots.
const game = { on: false, t: 0, score: 0, bunnies: [], spawnT: 0, endAt: 0, result: null, last: 0 };
const GAME_TIME = 60, GAME_BUNNIES = 5;
const toonMat = (hex) => new THREE.ShaderMaterial({
  uniforms: { ...shared, col: { value: new THREE.Color(hex) } },
  vertexShader: `varying vec3 vN; varying vec3 vW; void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; vN = normalize(mat3(modelMatrix) * normal); gl_Position = projectionMatrix * viewMatrix * w; }`,
  fragmentShader: /* glsl */`
    ${common}
    uniform vec3 col, sunDir, sunColor, skyAmbient, wb; uniform float exposure; varying vec3 vN; varying vec3 vW;
    void main() {
      vec3 n = normalize(vN), v = normalize(cameraPosition - vW);
      float wrap = clamp(dot(n, sunDir) * 0.5 + 0.5, 0.0, 1.0);
      vec3 E = sunColor * wrap * 0.55 + skyAmbient * 3.14159 * (0.7 + 0.3 * n.y) + vec3(0.12);
      vec3 c = col * E / 3.14159 + col * pow(1.0 - max(dot(n, v), 0.0), 3.0) * 0.35;   // a soft fuzzy rim
      gl_FragColor = vec4(finish(c, exposure, wb), 1.0);
    }`,
});
const bunnyParts = {
  body: new THREE.SphereGeometry(0.15, 16, 12), head: new THREE.SphereGeometry(0.1, 16, 12),
  ear: new THREE.CapsuleGeometry(0.03, 0.12, 4, 8), eye: new THREE.SphereGeometry(0.032, 12, 8), pupil: new THREE.SphereGeometry(0.016, 8, 6),
  nose: new THREE.SphereGeometry(0.016, 8, 6), tail: new THREE.SphereGeometry(0.05, 10, 8),
  hat: new THREE.SphereGeometry(0.085, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2), brim: new THREE.CylinderGeometry(0.11, 0.11, 0.012, 16),
};
const bunnyMats = { dust: toonMat(0xcfc8bd), gold: toonMat(0xf2c14e), pink: toonMat(0xe89aa8), hat: toonMat(0xf5c400),
  white: new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }), black: new THREE.MeshBasicMaterial({ color: 0x111111, toneMapped: false }) };
function makeBunny(gold, hat) {
  const g = new THREE.Group(), body = new THREE.Group(); g.add(body);
  const fur = gold ? bunnyMats.gold : bunnyMats.dust;
  const add = (geo, mat, x, y, z, parent = body) => { const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); parent.add(m); return m; };
  add(bunnyParts.body, fur, 0, 0.15, 0).scale.set(1, 0.9, 1.15);
  const head = new THREE.Group(); head.position.set(0, 0.29, 0.11); body.add(head);
  add(bunnyParts.head, fur, 0, 0, 0, head);
  const ears = [-1, 1].map((s) => { const e = new THREE.Group(); e.position.set(s * 0.045, 0.07, -0.01); head.add(e); add(bunnyParts.ear, fur, 0, 0.08, 0, e); e.rotation.z = -s * 0.25; return e; });
  const pupils = [-1, 1].map((s) => { add(bunnyParts.eye, bunnyMats.white, s * 0.042, 0.025, 0.08, head); return add(bunnyParts.pupil, bunnyMats.black, s * 0.042, 0.025, 0.108, head); });
  add(bunnyParts.nose, bunnyMats.pink, 0, -0.01, 0.1, head);
  add(bunnyParts.tail, bunnyMats.white, 0, 0.17, -0.17);
  if (hat) { add(bunnyParts.hat, bunnyMats.hat, 0, 0.055, 0, head); add(bunnyParts.brim, bunnyMats.hat, 0, 0.055, 0.015, head); ears.forEach((e) => { e.position.y = 0.09; e.scale.setScalar(0.7); }); }
  g.userData = { body, head, ears, pupils };
  g.traverse((o) => { o.frustumCulled = false; });
  scene.add(g);
  return g;
}
// confetti
const CONF = 160;
const confetti = new THREE.InstancedMesh(new THREE.PlaneGeometry(0.035, 0.022), new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, toneMapped: false }), CONF);
confetti.frustumCulled = false; confetti.count = 0; scene.add(confetti);
const confP = Array.from({ length: CONF }, () => ({ p: new THREE.Vector3(), v: new THREE.Vector3(), r: new THREE.Euler(), w: new THREE.Vector3(), life: 0 }));
const confCols = [0xff5d8f, 0xffd23f, 0x3bceac, 0x5aa9e6, 0xb388eb, 0xff8c42].map((c) => new THREE.Color(c));
let confNext = 0;
for (let i = 0; i < CONF; i++) confetti.setColorAt(i, confCols[i % confCols.length]);
function burst(at, gold) {
  for (let i = 0; i < 40; i++) {
    const k = confNext++ % CONF, c = confP[k];
    c.p.copy(at); c.v.set(Math.random() - 0.5, Math.random() * 0.9 + 0.6, Math.random() - 0.5).multiplyScalar(3.2);
    c.w.set(Math.random() * 12, Math.random() * 12, Math.random() * 12); c.life = 1.3 + Math.random() * 0.5;
    confetti.setColorAt(k, gold ? confCols[1] : confCols[k % confCols.length]);
  }
  confetti.instanceColor.needsUpdate = true;
}
const confM = new THREE.Matrix4(), confQ = new THREE.Quaternion(), confS = new THREE.Vector3(1, 1, 1);
function updateConfetti(dt) {
  let n = 0;
  for (let i = 0; i < CONF; i++) {
    const c = confP[i];
    if (c.life > 0) {
      c.life -= dt; c.v.y -= 6 * dt; c.v.multiplyScalar(1 - dt * 1.5); c.p.addScaledVector(c.v, dt);
      c.r.x += c.w.x * dt; c.r.y += c.w.y * dt; c.r.z += c.w.z * dt;
      confS.setScalar(Math.min(1, c.life * 2));
    } else confS.setScalar(0);
    confM.compose(c.p, confQ.setFromEuler(c.r), confS); confetti.setMatrixAt(i, confM);
    if (c.life > 0) n = i + 1;
  }
  confetti.count = n; confetti.instanceMatrix.needsUpdate = true;
}
// speech bubbles
const QUIPS = ['BOING!', 'EEK!', 'NOT THE EARS!', 'I WAS DUSTING!', 'SQUEAK!', 'RUDE!', 'TELL MY ROOMBA…', 'WORTH IT', 'MY HAT!', 'OOF', 'BYE!', 'POOF!'];
const bubbles = [0, 1, 2, 3].map(() => {
  const c = document.createElement('canvas'); c.width = 320; c.height = 96;
  const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
  const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, toneMapped: false }));
  s.scale.set(0.5, 0.15, 1); s.renderOrder = 1003; s.visible = false; scene.add(s);
  return { s, c, tex, t: 0 };
});
let bubbleNext = 0;
function quip(at, text) {
  const b = bubbles[bubbleNext++ % bubbles.length], x = b.c.getContext('2d');
  x.clearRect(0, 0, 320, 96); x.fillStyle = '#fffaf0'; x.beginPath(); x.roundRect(6, 6, 308, 70, 35); x.fill();
  x.beginPath(); x.moveTo(140, 74); x.lineTo(160, 94); x.lineTo(176, 74); x.fill();
  x.strokeStyle = C.copper; x.lineWidth = 4; x.beginPath(); x.roundRect(6, 6, 308, 70, 35); x.stroke();
  x.fillStyle = '#3a2a1f'; x.font = `700 30px ${HEAD}`; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(text, 160, 42, 290);
  b.tex.needsUpdate = true; b.s.position.copy(at); b.s.visible = true; b.t = 0;
}
function updateBubbles(dt) {
  for (const b of bubbles) if (b.s.visible) { b.t += dt; b.s.position.y += dt * 0.35; b.s.material.opacity = Math.min(1, 3 * (1.4 - b.t)); if (b.t > 1.4) b.s.visible = false; }
}
// the beam's flash
const tracer = new THREE.Mesh(new THREE.CylinderGeometry(0.004, 0.004, 1, 6, 1, true).rotateX(Math.PI / 2).translate(0, 0, -0.5),
  new THREE.MeshBasicMaterial({ color: 0xff6fae, transparent: true, depthTest: false, blending: THREE.AdditiveBlending, toneMapped: false }));
tracer.renderOrder = 1001; tracer.visible = false; tracer.frustumCulled = false; scene.add(tracer);
let tracerT = 0;
// the score, floating above your view
const hudCanvas = document.createElement('canvas'); hudCanvas.width = 512; hudCanvas.height = 96;
const hudTex = new THREE.CanvasTexture(hudCanvas); hudTex.colorSpace = THREE.SRGBColorSpace;
const hud = new THREE.Mesh(new THREE.PlaneGeometry(0.42, 0.079), new THREE.MeshBasicMaterial({ map: hudTex, transparent: true, depthTest: false, toneMapped: false }));
hud.renderOrder = 1002; hud.visible = false; hud.position.set(0, 0.3, -1.15); camera.add(hud);
let hudKey = '';
function drawHud(line1) {
  if (line1 === hudKey) return; hudKey = line1;
  const x = hudCanvas.getContext('2d');
  x.clearRect(0, 0, 512, 96); x.fillStyle = 'rgba(36,25,18,0.88)'; x.beginPath(); x.roundRect(3, 3, 506, 90, 45); x.fill();
  x.strokeStyle = '#ff6fae'; x.lineWidth = 4; x.stroke();
  x.fillStyle = C.cream; x.font = `700 30px ${HEAD}`; x.textAlign = 'center'; x.textBaseline = 'middle'; x.fillText(line1, 256, 50, 480);
  hudTex.needsUpdate = true;
}
// sounds (made on the spot)
const gsfx = (() => {
  const ctx = () => { audioCtx = audioCtx || new AudioContext(); if (audioCtx.state === 'suspended') audioCtx.resume(); return audioCtx; };
  const tone = (type, f0, f1, dur, vol, at = 0) => {
    try {
      const a = ctx(), t = a.currentTime + at, o = a.createOscillator(), g = a.createGain();
      o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
      g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(a.destination); o.start(t); o.stop(t + dur + 0.02);
    } catch (e) { /* no sound */ }
  };
  return {
    pew() { tone('square', 1500, 220, 0.13, 0.05); },
    pop(gold) { tone('sine', 260, 900, 0.18, 0.18); tone('triangle', 1800, 2900, 0.08, 0.06, 0.05); if (gold) { tone('sine', 1047, 1047, 0.12, 0.08, 0.12); tone('sine', 1568, 1568, 0.2, 0.08, 0.22); } },
    bonk() { tone('sine', 180, 70, 0.12, 0.1); },
    start() { [523, 659, 784, 1047].forEach((f, i) => tone('triangle', f, f, 0.14, 0.08, i * 0.11)); },
    end() { [784, 659, 523, 392].forEach((f, i) => tone('triangle', f, f * 0.98, 0.2, 0.08, i * 0.15)); tone('sine', 196, 98, 0.6, 0.08, 0.6); },
  };
})();
function gameBase() { return renderer.xr.isPresenting ? rig.position.y : headWorld().y - 1.6; }
function spawnBunny() {
  const h = headWorld(), base = gameBase();
  for (let tries = 0; tries < 14; tries++) {
    const a = Math.random() * Math.PI * 2, d = 2.5 + Math.random() * 6.5;
    const at = new THREE.Vector3(h.x + Math.sin(a) * d, 0, h.z + Math.cos(a) * d);
    const fy = floorBelow(at.x, base + 1.4, at.z);
    if (fy === null || Math.abs(fy - base) > 1.2) continue;
    at.y = fy;
    const look = at.clone().add(new THREE.Vector3(0, 0.25, 0)), dir = look.clone().sub(h), dist = dir.length();
    raycaster.set(h, dir.normalize()); raycaster.far = dist;
    const blocked = raycaster.intersectObjects(state.colliders, false).length > 0; raycaster.far = Infinity;
    if (blocked) continue;
    const gold = Math.random() < 0.12, hat = !gold && Math.random() < 0.4;
    const g = makeBunny(gold, hat);
    g.position.copy(at); g.rotation.y = Math.atan2(h.x - at.x, h.z - at.z);
    g.scale.setScalar(0.01);
    game.bunnies.push({ g, gold, from: at.clone(), to: at.clone(), hopT: 1, wait: 0.4 + Math.random(), grow: 0, dying: 0, wob: Math.random() * 10 });
    return true;
  }
  return false;
}
function removeBunny(b) {
  scene.remove(b.g);
  game.bunnies.splice(game.bunnies.indexOf(b), 1);
}
function startGame() {
  stopGame(true);
  game.on = true; game.t = GAME_TIME; game.score = 0; game.spawnT = 0; game.result = null;
  marker.visible = false; arcMesh.visible = false;
  gsfx.start(); showToast('Dust bunnies! Shoot them!');
}
function stopGame(quiet) {
  game.on = false;
  for (const b of [...game.bunnies]) removeBunny(b);
  for (const h of hands) if (h.laser) h.laser.material.color.setHex(0xf0e2d3);
  if (!quiet) { hud.visible = false; showToast('Game stopped'); }
}
function rank(s) { return s < 5 ? 'Dust Bunny Sympathiser' : s < 12 ? 'Junior Janitor' : s < 20 ? 'Dust Buster' : s < 30 ? 'Roomba Supreme' : 'Legend of the Lint'; }
function endGame() {
  const s = game.score;
  stopGame(true);
  game.result = { until: state.time + 6 };
  drawHud(`${s} BUNNIES · ${rank(s).toUpperCase()}`);
  gsfx.end(); showToast(`Final score: ${s}`); drawMenu();
}
// a shot along a ray: the nearest bunny in front of the first wall
function gameShootRay(o, d) {
  raycaster.set(o, d); raycaster.far = 60;
  const wall = raycaster.intersectObjects(state.colliders, false)[0]; raycaster.far = Infinity;
  const far = wall ? wall.distance : 60;
  let best = null, bd = far;
  const c = new THREE.Vector3();
  for (const b of game.bunnies) {
    if (b.dying) continue;
    c.copy(b.g.position).y += 0.2 * b.g.scale.y;
    const t = c.clone().sub(o).dot(d); if (t < 0 || t > bd) continue;
    if (o.clone().addScaledVector(d, t).distanceTo(c) < 0.27) { best = b; bd = t; }
  }
  tracer.position.copy(o); tracer.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, -1), d); tracer.scale.set(1, 1, best ? bd : far);
  tracer.visible = true; tracerT = 0.12;
  gsfx.pew();
  if (best) {
    best.dying = 0.001;
    const pts = best.gold ? 5 : 1;
    game.score += pts;
    const at = best.g.position.clone().add(new THREE.Vector3(0, 0.25, 0));
    burst(at, best.gold); gsfx.pop(best.gold);
    quip(at.clone().add(new THREE.Vector3(0, 0.35, 0)), best.gold ? '+5 SHINY!' : QUIPS[Math.floor(Math.random() * QUIPS.length)]);
  } else if (wall) { gsfx.bonk(); if (renderer.xr.isPresenting) { flash.position.copy(wall.point).addScaledVector(d, -0.02); flash.scale.setScalar(0.6); flash.material.opacity = 1; flash.visible = true; shot.flashT = 0.15; } }
}
function gameFire(h) {
  phaser.userData.tip.getWorldPosition(tmp); phaser.getWorldQuaternion(tmpQ);
  const o = h === phaserHand && phaser.visible ? tmp.clone() : h.ray.getWorldPosition(new THREE.Vector3());
  const q = h === phaserHand && phaser.visible ? tmpQ.clone() : h.ray.getWorldQuaternion(new THREE.Quaternion());
  gameShootRay(o, new THREE.Vector3(0, 0, -1).applyQuaternion(q).normalize());
}
// while playing, the phaser shows a straight pink beam instead of the jumping arc
function aimGame(h) {
  aimRay(h);
  raycaster.far = 60;
  const hit = raycaster.intersectObjects(state.colliders, false)[0]; raycaster.far = Infinity;
  h.door = undefined; h.target = null; h.arcPts = null;
  arcMesh.visible = false; marker.visible = false;
  h.laser.material.color.setHex(0xff6fae); h.laser.visible = true; h.laser.scale.z = hit ? hit.distance : 20;
}
function updateGame(dt, head) {
  updateConfetti(dt); updateBubbles(dt);
  if (tracerT > 0) { tracerT -= dt; tracer.material.opacity = Math.max(0, tracerT / 0.12); if (tracerT <= 0) tracer.visible = false; }
  if (!game.on) {
    if (game.result && state.time > game.result.until) { game.result = null; hud.visible = false; }
    else hud.visible = !!game.result;
    return;
  }
  game.t -= dt;
  if (game.t <= 0) { endGame(); return; }
  hud.visible = true;
  drawHud(`BUNNIES ${game.score}   ·   0:${String(Math.ceil(game.t)).padStart(2, '0')}`);
  game.spawnT -= dt;
  if (game.bunnies.filter((b) => !b.dying).length < GAME_BUNNIES && game.spawnT <= 0) { game.spawnT = spawnBunny() ? 0.7 : 0.3; }
  const base = gameBase();
  for (const b of [...game.bunnies]) {
    const u = b.g.userData;
    b.wob += dt;
    if (b.dying) {                                          // spin, stretch and vanish
      b.dying += dt;
      const k = b.dying / 0.25;
      b.g.rotation.y += dt * 25; b.g.scale.set(1 - k, 1 + k * 1.5, 1 - k);
      if (k >= 1) removeBunny(b);
      continue;
    }
    if (b.grow < 1) { b.grow = Math.min(1, b.grow + dt * 3); b.g.scale.setScalar(0.01 + 0.99 * (1 - Math.pow(1 - b.grow, 3))); }
    if (b.hopT < 1) {                                       // mid-hop: an arc, stretched in the air
      b.hopT = Math.min(1, b.hopT + dt / 0.42);
      const s = b.hopT;
      b.g.position.lerpVectors(b.from, b.to, s); b.g.position.y += Math.sin(Math.PI * s) * 0.38;
      u.body.scale.set(0.9, 1.15, 0.9);
      if (s >= 1) { u.body.scale.set(1.25, 0.7, 1.25); b.wait = 0.25 + Math.random() * 1.1; }
    } else {
      u.body.scale.lerp(new THREE.Vector3(1, 1, 1), 1 - Math.exp(-dt * 10));
      const toYou = Math.atan2(head.x - b.g.position.x, head.z - b.g.position.z);
      let dy = toYou - b.g.rotation.y; dy = Math.atan2(Math.sin(dy), Math.cos(dy)); b.g.rotation.y += dy * (1 - Math.exp(-dt * 4));
      b.wait -= dt;
      if (b.wait <= 0) {                                    // pick a hop: sideways and about, never through a wall
        for (let tries = 0; tries < 6; tries++) {
          const a = Math.random() * Math.PI * 2, d = 0.6 + Math.random() * 1.1;
          const to = b.g.position.clone().add(new THREE.Vector3(Math.sin(a) * d, 0, Math.cos(a) * d));
          if (to.distanceTo(head.clone().setY(to.y)) < 1.4) continue;          // (not into your face)
          raycaster.set(b.g.position.clone().add(new THREE.Vector3(0, 0.3, 0)), new THREE.Vector3(Math.sin(a), 0, Math.cos(a))); raycaster.far = d + 0.3;
          const blocked = raycaster.intersectObjects(state.colliders, false).length > 0; raycaster.far = Infinity;
          if (blocked) continue;
          const fy = floorBelow(to.x, b.g.position.y + 0.8, to.z);
          if (fy === null || Math.abs(fy - b.g.position.y) > 0.45) continue;
          to.y = fy; b.from.copy(b.g.position); b.to.copy(to); b.hopT = 0; b.g.rotation.y = Math.atan2(to.x - b.from.x, to.z - b.from.z);
          break;
        }
        if (b.hopT >= 1) b.wait = 0.4;
      }
    }
    u.ears.forEach((e, i) => { e.rotation.x = Math.sin(b.wob * 9 + i * 1.7) * 0.25; });               // ears wiggle
    u.pupils.forEach((p, i) => { p.position.x = (i ? 1 : -1) * 0.042 + Math.sin(b.wob * 13 + i) * 0.008; p.position.y = 0.025 + Math.cos(b.wob * 11 + i * 2) * 0.008; });  // googly eyes
    if (Math.abs(b.g.position.y - base) > 3) removeBunny(b);
  }
}
// the laptop: G starts / stops the game, a click (not a drag) shoots where you click
addEventListener('keydown', (e) => { if (e.code === 'KeyG' && !renderer.xr.isPresenting) (game.on ? stopGame() : startGame()); });
let clickFrom = null;
renderer.domElement.addEventListener('pointerdown', (e) => { clickFrom = [e.clientX, e.clientY]; });
renderer.domElement.addEventListener('pointerup', (e) => {
  if (renderer.xr.isPresenting || !clickFrom || Math.hypot(e.clientX - clickFrom[0], e.clientY - clickFrom[1]) > 5) return;
  const r = renderer.domElement.getBoundingClientRect(), rc = new THREE.Raycaster();
  rc.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1), camera);
  if (game.on) { gameShootRay(rc.ray.origin.clone().addScaledVector(rc.ray.direction, 0.3), rc.ray.direction.clone()); return; }
  // a click on a door, drawer or cupboard (within 12 m) opens or closes it
  rc.far = 12;
  const hit = rc.intersectObjects(state.colliders, false)[0];
  if (hit && hit.object.userData.doorLeaf !== undefined) toggleDoor(hit.object.userData.doorLeaf, headWorld());
});

// ------------------------------------------------------------------ menu (a tray at your left hip, or B)
const MENU_W = 640, MENU_ROW = 84, MENU_COLS = 2;          // (a wide, shallow tray)
const menuItems = () => [
  { id: 'up', label: 'Jump up a floor' }, { id: 'down', label: 'Jump down a floor' },
  { id: 'brighter', label: state.userExposure > 1.01 ? `Brighter (${Math.round(Math.log(state.userExposure) / Math.log(1.25))}/3)` : 'Brighter' },
  { id: 'person', label: person.visible ? 'Remove person' : 'Show a person', on: person.visible },
  { id: 'game', label: game.on ? 'Stop game' : 'Play: Dust Bunnies', on: game.on },
  { id: 'exit', label: 'Exit VR', danger: true },
];
const menuCanvas = document.createElement('canvas');
const menuTex = new THREE.CanvasTexture(menuCanvas);
menuTex.colorSpace = THREE.SRGBColorSpace;
// (depth-tested: your hand and fingers stay in front of it when you reach over it)
const menuMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({ map: menuTex, transparent: true, depthTest: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }));
menuMesh.renderOrder = 10; menuMesh.visible = false; scene.add(menuMesh);
// The menu is a tray lying flat in front of your left hip, like a tablet on a tool belt. It follows your body
// (it turns with you, lazily, so looking around doesn't swing it) and only your right hand presses its buttons.
const tray = { yaw: null, anchor: null, following: false };
const TRAY = { forward: 0.32, left: 0.22, below: 0.52, turn: 15, tilt: 35 };   // metres from your head: in front, to the left, down;
                                                                        // turn: swung that many degrees round you to the left
function placeTray(dt) {
  const eyes = headWorld(), look = camera.getWorldDirection(new THREE.Vector3()), f = look.clone(); f.y = 0;
  if (f.lengthSq() < 1e-6) return;
  f.normalize();
  // your neck, not your eyes: turning or tipping your head swings your eyes round the neck by ~10 cm,
  // which would otherwise nudge the tray every time you look at it
  const head = eyes.clone().addScaledVector(f, -0.09); head.y -= 0.08;
  const want = Math.atan2(f.x, f.z);
  if (tray.yaw === null) tray.yaw = want;
  let d = want - tray.yaw; d = Math.atan2(Math.sin(d), Math.cos(d));
  // It stands for your hips, which there's no sensor for, so it only turns when you've clearly turned your
  // body: your head stays more than ~50 degrees off for a full second while you're looking ahead (not down,
  // not at the tray, hand not over it). Looking down and to the left at the tray never moves it.
  const reaching = hands.some((h) => h.trayNear);
  const toTray = menuMesh.position.clone().sub(eyes).normalize();
  const lookingAtTray = menuMesh.visible && look.dot(toTray) > Math.cos(45 * Math.PI / 180);
  const lookingDown = look.y < -0.45;                                       // more than ~27 degrees down
  const hold = reaching || lookingAtTray || lookingDown;
  if (hold || Math.abs(d) < 0.85) tray.offFor = 0; else tray.offFor = (tray.offFor || 0) + dt;
  if (tray.offFor > 1.0) tray.following = true;
  if (tray.following && !hold) { tray.yaw += d * (1 - Math.exp(-dt * 3)); if (Math.abs(d) < 0.08) { tray.following = false; tray.offFor = 0; } }
  else if (hold) tray.following = false;
  const ty = tray.yaw + TRAY.turn * Math.PI / 180;                         // (+ = counter-clockwise seen from above)
  const fw = new THREE.Vector3(Math.sin(ty), 0, Math.cos(ty)), right = new THREE.Vector3(-fw.z, 0, fw.x);
  const floor = rig.position.y;
  // anchored to your body, not your head: it follows where you stand slowly (leaning or looking down doesn't
  // move it), jumps with you when you teleport, and holds still while your hand is over it
  if (!tray.anchor || tray.anchor.distanceTo(head) > 0.6) tray.anchor = head.clone();
  else if (!hold) {
    const off = head.clone().sub(tray.anchor), flat = Math.hypot(off.x, off.z);
    if (flat > 0.25 || Math.abs(off.y) > 0.25) tray.moving = true;                  // a real step (or sitting / standing), not a lean
    if (tray.moving) { tray.anchor.lerp(head, 1 - Math.exp(-dt * 3)); if (flat < 0.05 && Math.abs(off.y) < 0.05) tray.moving = false; }
  }
  menuMesh.position.copy(tray.anchor).addScaledVector(fw, TRAY.forward).addScaledVector(right, -TRAY.left);
  menuMesh.position.y = Math.max(floor + 0.45, tray.anchor.y - TRAY.below);
  // tilted up towards you (like a tablet held at the hip), its top edge away from you
  const tl = TRAY.tilt * Math.PI / 180, up = new THREE.Vector3(0, 1, 0);
  const ty2 = fw.clone().multiplyScalar(Math.cos(tl)).addScaledVector(up, Math.sin(tl));
  const tz = up.clone().multiplyScalar(Math.cos(tl)).addScaledVector(fw, -Math.sin(tl));
  menuMesh.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(right, ty2, tz));
  menuMesh.updateMatrixWorld(true);
}
let menuRects = [], menuHover = -1, menuForced = false;
// CvdZ panel: dark warm card with a copper outline (the logo's rounded frame), Quicksand title, pill buttons
function drawMenu() {
  const items = menuItems();
  const rows = Math.ceil(items.length / MENU_COLS);
  const top = 118;
  menuCanvas.width = MENU_W; menuCanvas.height = top + rows * MENU_ROW + 14;
  const c = menuCanvas.getContext('2d');
  c.clearRect(0, 0, MENU_W, menuCanvas.height);
  c.fillStyle = 'rgba(36,25,18,0.95)'; c.beginPath(); c.roundRect(3, 3, MENU_W - 6, menuCanvas.height - 6, 34); c.fill();
  c.strokeStyle = C.copper; c.lineWidth = 5; c.stroke();
  if (logo.complete && logo.naturalWidth) c.drawImage(logo, 26, 22, 52, 52 * logo.naturalHeight / logo.naturalWidth);
  c.textAlign = 'left'; c.textBaseline = 'alphabetic';
  c.fillStyle = C.muted; c.font = `600 15px ${BODY}`;
  if ('letterSpacing' in c) c.letterSpacing = '5px';
  c.fillText('CVDZ  ·  ARCHICAD VR', 96, 48);
  if ('letterSpacing' in c) c.letterSpacing = '0px';
  c.fillStyle = C.cream; c.font = `700 32px ${HEAD}`;
  c.fillText(state.meta.name, 96, 86, MENU_W - 120);
  const colW = (MENU_W - 40) / MENU_COLS;
  menuRects = items.map((it, i) => ({ it, x: 20 + (i % MENU_COLS) * colW, y: top + Math.floor(i / MENU_COLS) * MENU_ROW, w: colW - 16, h: MENU_ROW - 14 }));
  menuRects.forEach((r, i) => {
    const pressed = pressFlash && pressFlash.idx === i && performance.now() < pressFlash.until;
    const hot = i === menuHover || pressed;
    c.fillStyle = pressed ? '#9fcb92' : hot ? C.copper : r.it.on ? C.accent : r.it.danger ? '#5a2a22' : C.panel;
    c.beginPath(); c.roundRect(r.x, r.y, r.w, r.h, r.h / 2); c.fill();
    if (!hot && !r.it.on) { c.strokeStyle = C.line; c.lineWidth = 2; c.stroke(); }
    c.fillStyle = hot || r.it.on ? '#fff' : C.cream; c.font = `600 19px ${BODY}`; c.textAlign = 'center'; c.textBaseline = 'middle';
    if ('letterSpacing' in c) c.letterSpacing = '2.5px';
    c.fillText(r.it.label.toUpperCase(), r.x + r.w / 2, r.y + r.h / 2 + 1, r.w - 22);
    if ('letterSpacing' in c) c.letterSpacing = '0px';
  });
  menuTex.needsUpdate = true;
  menuMesh.scale.set(0.38, 0.38 * menuCanvas.height / MENU_W, 1);
}
function menuAction(id) {
  if (id === 'refl' || id === 'detail' || id === 'glow' || id === 'shadow') { realism[id] = !realism[id]; applyRealism(); drawMenu(); showToast({ refl: 'Reflections', detail: 'Materials', glow: 'Light glow', shadow: 'Sharp shadows' }[id] + (realism[id] ? ' on' : ' off')); return; }
  if (id.startsWith('preset:')) setPreset(id.slice(7)).then(drawMenu);
  else if (id === 'grass') { state.grassOn = !state.grassOn; showToast(state.grassOn ? 'Grass on' : 'Grass off'); }
  else if (id === 'start') goToStart('menu');
  else if (id === 'mac') { stream.setEnabled(!stream.enabled); showToast(stream.enabled ? 'Mac rendering on' : 'Headset rendering'); }
  else if (id === 'character') { character.state.on = !character.state.on; localStorage.setItem('character', character.state.on ? 'on' : 'off'); showToast(character.state.on ? 'Character on' : 'Character off'); }
  else if (id === 'darker') { state.userExposure /= 1.25; applyExposure(); }
  else if (id === 'brighter') {                     // three steps brighter, then back to normal
    state.userExposure = state.userExposure > 1.9 ? 1 : state.userExposure * 1.25; applyExposure();
    showToast(state.userExposure > 1.01 ? 'Brighter' : 'Normal brightness');
  }
  else if (id === 'up' || id === 'down') jumpFloor(id === 'up' ? 1 : -1);
  else if (id === 'turnL') snapTurn(Math.PI / 6);
  else if (id === 'turnR') snapTurn(-Math.PI / 6);
  else if (id === 'person') togglePerson();
  else if (id === 'game') { if (game.on) stopGame(); else startGame(); }
  else if (id === 'exit') renderer.xr.getSession()?.end();
  drawMenu();
}
// left palm facing up (or towards your face): the menu floats just above the hand
function palmUp(h) {
  const w = jointPos(h, 'wrist'), i = jointPos(h, 'index-finger-phalanx-proximal'), p = jointPos(h, 'pinky-finger-phalanx-proximal');
  if (!w || !i || !p) return null;
  const n = i.clone().sub(w).cross(p.clone().sub(w)).normalize().negate();      // left palm normal
  const toHead = headWorld().sub(w).normalize();
  return Math.max(n.y, n.dot(toHead)) > 0.55 ? { pos: w.clone().lerp(i, 0.5).addScaledVector(n, 0.12), n } : null;
}
// a soft click when a tray button is pressed (the hands have no buzz to feel)
var audioCtx = null, pressFlash = null;      // (var: drawMenu may read it before this line runs)
function trayClick() {
  try {
    audioCtx = audioCtx || new AudioContext();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain(), t = audioCtx.currentTime;
    o.frequency.setValueAtTime(1800, t); o.frequency.exponentialRampToValueAtTime(600, t + 0.04);
    g.gain.setValueAtTime(0.12, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.06);
    o.connect(g).connect(audioCtx.destination); o.start(t); o.stop(t + 0.07);
  } catch (e) { /* no sound */ }
}
function placeMenu(pos) {
  menuMesh.position.copy(pos);
  menuMesh.lookAt(headWorld());
}
function menuTouch(h) {
  if (!menuMesh.visible) return false;
  let px = null, click = false;
  const tip = jointPos(h, 'index-finger-tip');
  if (tip) {                                               // fingertip touch
    const loc = menuMesh.worldToLocal(tip.clone());
    h.trayNear = Math.abs(loc.x) < 0.7 && Math.abs(loc.y) < 0.7 && loc.z < 0.3 && loc.z > -0.2;
    if (Math.abs(loc.x) < 0.52 && Math.abs(loc.y) < 0.52 && loc.z < 0.25 && loc.z > -0.2) {
      px = { x: (loc.x + 0.5) * MENU_W, y: (0.5 - loc.y) * menuCanvas.height };
      // the button is the one your finger was over on the way down (2.5 cm above), so sliding a little as you
      // touch doesn't change it; it fires when the fingertip reaches the tray, and again only after you lift
      // it 3 cm away
      if (loc.z > 0.025) h.trayAim = px;
      const touching = h.touching ? loc.z < 0.03 : loc.z < 0.008;
      if (touching && !h.touching && h.trayAim) { px = h.trayAim; click = true; }
      h.touching = touching;
    } else { h.touching = false; h.trayAim = null; }
  } else {                                                  // controller: point and pull the trigger
    aimRay(h);
    const hit = raycaster.intersectObject(menuMesh, false)[0];
    if (hit) {
      px = { x: hit.uv.x * MENU_W, y: (1 - hit.uv.y) * menuCanvas.height };
      h.laser.visible = true; h.laser.scale.z = h.laser.userData.len = hit.distance;
      const pressed = !!(h.source.gamepad && h.source.gamepad.buttons[0] && h.source.gamepad.buttons[0].pressed);
      click = pressed && !h.prev[0];
    }
  }
  const idx = px ? menuRects.findIndex((r) => px.x >= r.x && px.x <= r.x + r.w && px.y >= r.y && px.y <= r.y + r.h) : -1;
  if (idx !== menuHover) { menuHover = idx; drawMenu(); }
  if (click && idx >= 0 && !tray.following) { pressFlash = { idx, until: performance.now() + 180 }; drawMenu(); setTimeout(drawMenu, 220); trayClick(); menuAction(menuRects[idx].it.id); }
  return !!px;
}

// a short message that floats in front of you
const toastCanvas = document.createElement('canvas'); toastCanvas.width = 512; toastCanvas.height = 96;
const toastTex = new THREE.CanvasTexture(toastCanvas); toastTex.colorSpace = THREE.SRGBColorSpace;
const toastMesh = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.094), new THREE.MeshBasicMaterial({ map: toastTex, transparent: true, depthTest: false }));
toastMesh.renderOrder = 1001; toastMesh.visible = false; toastMesh.position.set(0, -0.25, -1.1); camera.add(toastMesh);
let toastUntil = 0;
function showToast(text) {
  const c = toastCanvas.getContext('2d');
  c.clearRect(0, 0, 512, 96); c.fillStyle = 'rgba(36,25,18,0.9)'; c.beginPath(); c.roundRect(3, 3, 506, 90, 45); c.fill();
  c.strokeStyle = C.copper; c.lineWidth = 4; c.stroke();
  c.fillStyle = C.cream; c.font = `600 26px ${BODY}`; c.textAlign = 'center'; c.textBaseline = 'middle';
  if ('letterSpacing' in c) c.letterSpacing = '4px';
  c.fillText(text.toUpperCase(), 256, 50, 470);
  if ('letterSpacing' in c) c.letterSpacing = '0px';
  toastTex.needsUpdate = true; toastMesh.visible = true; toastUntil = performance.now() + 2000;
}

// ------------------------------------------------------------------ per frame
let handNoteShown = false;
function updateXR(dt) {
  let menuShown = !menuForced;
  if (menuShown) { if (!menuMesh.visible) drawMenu(); menuMesh.visible = true; placeTray(dt); }
  hands.forEach(updatePinch);
  for (const h of hands) {
    if (!h.source) continue;
    const left = h.source.handedness === 'left', isHand = !!h.source.hand;
    const gp = h.source.gamepad;
    const pressed = (i) => !!(gp && gp.buttons[i] && gp.buttons[i].pressed);
    h.laser.visible = false;
    if (!left && menuTouch(h)) { h.prev = gp ? gp.buttons.map((b) => b.pressed) : []; continue; }
    if (isHand) {
      // Tracked hands don't move you (by request: the controllers do that). They still touch the menu tray and
      // push doors, drawers and cupboards open. The first time, a note says to pick up the controllers.
      if (!handNoteShown) { handNoteShown = true; showToast('Pick up the controllers to move around'); }
      h.prev = gp ? gp.buttons.map((b) => b.pressed) : [];
      continue;
    }
    const ax = gp && gp.axes.length >= 4 ? [gp.axes[2], gp.axes[3]] : [0, 0];
    if (!left) {
      // RIGHT controller (the phaser): aim with the trigger held, or push the stick forward; let go to jump
      // (or to open the door / drawer / cupboard the beam is on). Stick left / right turns you 30 degrees.
      if (ax[1] < -0.65 && Math.abs(ax[0]) < 0.55) h.stickAim = true;
      else if (Math.hypot(ax[0], ax[1]) < 0.3) h.stickAim = false;
      const aiming = pressed(0) || h.stickAim;
      aimLaser(h);
      h.charge = aiming && (h.target || h.door !== undefined) ? Math.min(1, (h.charge || 0) + dt * 2.5) : 0;   // (the phaser glows while you aim)
      if (game.on) { if (pressed(0) && !h.prev[0]) gameFire(h); }
      else {
        if (aiming && !h.wasAiming) { h.pinchDoor = h.door; h.shotPts = h.arcPts; }
        if (!aiming && h.wasAiming) {
          const door = h.door !== undefined ? h.door : h.pinchDoor, target = h.target;
          if (door !== undefined) shoot(h, () => toggleDoor(door, headWorld()));
          else if (target) { h.shotPts = h.arcPts; shoot(h, () => teleportTo(target, pressed(0) ? 'trigger' : 'stick'), true); }
          h.pinchDoor = undefined;
        }
      }
      h.wasAiming = aiming;
      if (!h.stickAim) {
        if (h.snapReady && Math.abs(ax[0]) > 0.75) { snapTurn(-Math.sign(ax[0]) * Math.PI / 6); h.snapReady = false; }
        if (Math.abs(ax[0]) < 0.4) h.snapReady = true;
      }
      if (pressed(4) && !h.prev[4]) jumpFloor(1);                     // A: up a floor
      if (pressed(5) && !h.prev[5]) jumpFloor(-1);                    // B: down a floor
    } else if (gp) {
      // LEFT controller: the stick walks you (where you look); X = next time of day, Y = the menu in front of you
      if (Math.hypot(ax[0], ax[1]) > 0.2) {
        const f = camera.getWorldDirection(new THREE.Vector3()); f.y = 0; f.normalize();
        const r = new THREE.Vector3(-f.z, 0, f.x);
        const k = Math.min(1, (Math.hypot(ax[0], ax[1]) - 0.2) / 0.7), speed = 1.5 * k * (pressed(0) ? 2 : 1);   // (hold the trigger to hurry)
        rig.position.addScaledVector(f, -ax[1] * speed * dt).addScaledVector(r, ax[0] * speed * dt);
        const h0 = headWorld(); const fy = floorBelow(h0.x, h0.y, h0.z); if (fy !== null && Math.abs(fy - rig.position.y) < 0.6) rig.position.y = fy;
      }
      if (pressed(4) && !h.prev[4]) { const ps = state.meta.presets; const i = ps.findIndex((p) => p.id === state.preset.id); setPreset(ps[(i + 1) % ps.length].id); }
      if (pressed(5) && !h.prev[5]) { menuForced = !menuForced; drawMenu(); }
    }
    h.prev = gp ? gp.buttons.map((b) => b.pressed) : [];
  }
  if (menuForced) {                                        // (controller menu button: the menu in front of you instead)
    menuShown = true; menuMesh.visible = true;
    const head = headWorld(), f = camera.getWorldDirection(new THREE.Vector3()); f.y = 0; f.normalize();
    placeMenu(head.addScaledVector(f, 0.55).add(new THREE.Vector3(0, -0.2, 0)));
  }
  if (!menuShown) { menuMesh.visible = false; menuHover = -1; }
  if (!hands.some((h) => h.laser.visible && h.target)) { if (!hands.some((h) => h.laser.visible)) marker.visible = false; }
}

// ------------------------------------------------------------------ see the headset's view on a laptop
// The headset sends where it is and where it's looking ~10 times a second (tiny, so it costs it nothing);
// a page on the laptop with "Follow headset" on draws the same view, smoothed.
let poseSendT = 0, poseSending = false;
function sendPose(dt) {
  if (window.avrClient) return;
  poseSendT += dt;
  if (poseSendT < 0.1 || poseSending || !state.preset) return;
  poseSendT = 0; poseSending = true;
  const p = camera.getWorldPosition(new THREE.Vector3()), q = camera.getWorldQuaternion(new THREE.Quaternion());
  const body = JSON.stringify({ p: p.toArray().map((v) => +v.toFixed(3)), q: q.toArray().map((v) => +v.toFixed(4)),
                                preset: state.preset.id, pkg: state.pkg, exposure: +state.userExposure.toFixed(3),
                                character: !!character.state.on, winter: !!state.winter,
                                person: person.visible ? [...person.position.toArray().map((v) => +v.toFixed(3)), +person.rotation.y.toFixed(3)] : null });
  fetch(base + 'api/pose', { method: 'POST', body }).catch(() => {}).finally(() => { poseSending = false; });
}
const follow = { on: false, target: null, polling: false, pollT: 0, fresh: false };
function setFollow(on) {
  follow.on = on; follow.target = null;
  document.body.classList.toggle('following', on);
  $('follow').textContent = on ? 'Stop following' : 'Follow headset';
  if (on) { camera.fov = 90; status('Following the headset…'); }
  else { camera.fov = 75; rig.rotation.set(0, rig.rotation.y, 0); status(`${state.meta ? state.meta.name : ''}`); }
  camera.updateProjectionMatrix();
}
function updateFollow(dt) {
  follow.pollT += dt;
  if (follow.pollT > 0.08 && !follow.polling) {
    follow.pollT = 0; follow.polling = true;
    fetch(base + 'api/pose').then((r) => r.json()).then((d) => {
      const fresh = !!d && d.age < 3;
      if (fresh !== follow.fresh) status(fresh ? 'Following the headset' : 'Waiting for the headset to enter VR…');
      follow.fresh = fresh;
      if (!fresh) return;
      const P = d.pose;
      follow.target = { p: new THREE.Vector3().fromArray(P.p), q: new THREE.Quaternion().fromArray(P.q) };
      if (state.preset && P.preset !== state.preset.id && !follow.switching) {
        follow.switching = true; setPreset(P.preset).finally(() => { follow.switching = false; });
      }
      if (typeof P.winter === 'boolean' && P.winter !== !!state.winter) setWinter(P.winter, true);
      if (P.person !== undefined && JSON.stringify(P.person) !== follow.person) {
        follow.person = JSON.stringify(P.person); sunShadowDirty = true;
        person.visible = !!P.person; if (P.person) { person.position.fromArray(P.person); person.rotation.y = P.person[3]; }
      }
      if (typeof P.exposure === 'number' && P.exposure !== state.userExposure) { state.userExposure = P.exposure; applyExposure(); }
    }).catch(() => {}).finally(() => { follow.polling = false; });
  }
  if (!follow.target) return;
  const k = 1 - Math.exp(-dt * 10);                  // smooth the 10-a-second updates
  camera.position.set(0, 0, 0); camera.rotation.set(0, 0, 0);
  rig.position.lerp(follow.target.p, k);
  rig.quaternion.slerp(follow.target.q, k);
}
$('follow').onclick = () => setFollow(!follow.on);
addEventListener('keydown', (e) => { if (e.code === 'KeyF' && !renderer.xr.isPresenting) setFollow(!follow.on); });

// desktop preview: drag to look, W A S D to walk
const keys = new Set();
addEventListener('keydown', (e) => keys.add(e.code));
addEventListener('keyup', (e) => keys.delete(e.code));
let dragging = false;
renderer.domElement.addEventListener('pointerdown', () => { dragging = true; });
addEventListener('pointerup', () => { dragging = false; });
addEventListener('pointermove', (e) => {
  if (!dragging || renderer.xr.isPresenting || follow.on) return;
  rig.rotation.y -= e.movementX * 0.004;
  camera.rotation.x = Math.max(-1.4, Math.min(1.4, camera.rotation.x - e.movementY * 0.004));
});
function updateDesktop(dt) {
  const f = new THREE.Vector3(0, 0, -1).applyQuaternion(rig.quaternion), r = new THREE.Vector3(1, 0, 0).applyQuaternion(rig.quaternion);
  const v = new THREE.Vector3();
  if (keys.has('KeyW') || keys.has('ArrowUp')) v.add(f);
  if (keys.has('KeyS') || keys.has('ArrowDown')) v.sub(f);
  if (keys.has('KeyA') || keys.has('ArrowLeft')) v.sub(r);
  if (keys.has('KeyD') || keys.has('ArrowRight')) v.add(r);
  if (keys.has('KeyE')) v.y += 1;
  if (keys.has('KeyQ')) v.y -= 1;
  if (v.lengthSq()) rig.position.addScaledVector(v.normalize(), (keys.has('ShiftLeft') ? 6 : 1.8) * dt);
}

// ------------------------------------------------------------------ auto exposure (like the Mac app)
// ------------------------------------------------------------------ sharp sun shadows near you
// The sun doesn't move, so the shadow map is drawn once for the 80 m round you and again only when you've moved
// 15 m away from where it was drawn (a teleport), the light changes or a door has finished moving.
const SHADOW_SIZE = 4096, SHADOW_R = 40;
// (the colour part is never used: one byte a pixel instead of four, 48 MB less on the Quest)
const sunShadowRT = new THREE.WebGLRenderTarget(SHADOW_SIZE, SHADOW_SIZE, { depthBuffer: true, format: THREE.RedFormat });
sunShadowRT.depthTexture = new THREE.DepthTexture(SHADOW_SIZE, SHADOW_SIZE, THREE.UnsignedIntType);
sunShadowRT.depthTexture.compareFunction = THREE.LessEqualCompare;
sunShadowRT.depthTexture.minFilter = sunShadowRT.depthTexture.magFilter = THREE.LinearFilter;
const sunCam = new THREE.OrthographicCamera(-SHADOW_R, SHADOW_R, SHADOW_R, -SHADOW_R, 1, 900);
const shadowCentre = new THREE.Vector3(1e9, 0, 0);
let sunShadowDirty = true, sunShadowWait = 0, doorsWereMoving = false;
const depthSolid = new THREE.MeshDepthMaterial({ side: THREE.DoubleSide }), depthNone = new THREE.MeshBasicMaterial({ visible: false });
depthSolid.colorWrite = false;
const depthLeaf = new Map();
function depthFor(m) {
  if (!m || m.transparent || (m.uniforms && m.defines && m.defines.GLASS)) return depthNone;
  if (m.defines && m.defines.FOLIAGE && m.uniforms.map.value) {
    if (!depthLeaf.has(m)) { const d = new THREE.MeshDepthMaterial({ map: m.uniforms.map.value, alphaTest: 0.5, side: THREE.DoubleSide }); d.colorWrite = false; depthLeaf.set(m, d); }
    return depthLeaf.get(m);
  }
  return depthSolid;
}
function updateSunShadow(dt, head) {
  const on = realism.shadow && perf.level < 2 && !state.live && !!shared.sunTerm.value && state.preset && shared.sunDir.value.y > 0.02;
  shared.sunShadowInfo.value.x = on && shadowCentre.x < 1e8 ? 1 : 0;
  if (!on) return;
  const moving = state.doors.some((d) => Math.abs(d.amount - d.target) > 1e-3);
  if (doorsWereMoving && !moving) sunShadowDirty = true;
  doorsWereMoving = moving;
  const dx = head.x - shadowCentre.x, dz = head.z - shadowCentre.z;
  if (dx * dx + dz * dz > 15 * 15) sunShadowDirty = true;
  sunShadowWait -= dt;
  if (!sunShadowDirty || sunShadowWait > 0) return;
  sunShadowDirty = false; sunShadowWait = 0.5;
  drawSunShadow(head);
}
function drawSunShadow(centre) {
  const t0 = performance.now();
  shadowCentre.copy(centre);
  const sd = shared.sunDir.value;
  sunCam.position.copy(centre).addScaledVector(sd, 450);
  sunCam.up.set(0, 1, 0); if (Math.abs(sd.y) > 0.99) sunCam.up.set(0, 0, 1);
  sunCam.lookAt(centre);
  sunCam.updateMatrixWorld(true); sunCam.updateProjectionMatrix();
  // what casts: the building, the doors and the plants as they're drawn now; nothing else
  const casters = new Set();
  for (const m of state.building) casters.add(m);
  for (const d of state.doors) d.obj.traverse((o) => { if (o.isMesh) casters.add(o); });
  for (const c of state.doorCells || []) for (const m of c.merged) casters.add(m);
  for (const c of state.plantCells) for (const m of [...c.near, ...(c.far || [])]) if (m.visible) casters.add(m);
  if (person.visible) for (const m of person.children) if (m.isMesh) casters.add(m);
  const hidden = [], swapped = [];
  scene.traverse((o) => {
    if (o === scene) return;
    if (o.isMesh || o.isPoints || o.isLine || o.isSprite) {
      if (casters.has(o)) { swapped.push([o, o.material]); o.material = Array.isArray(o.material) ? o.material.map(depthFor) : depthFor(o.material); }
      else if (o.visible) { hidden.push(o); o.visible = false; }
    }
  });
  const plantsHidden = [];
  for (const c of state.plantCells) for (const m of [...c.near, ...(c.far || [])]) if (casters.has(m) && !m.visible) { plantsHidden.push(m); }
  const xr = renderer.xr.enabled, prevTarget = renderer.getRenderTarget(), bg = scene.background;
  renderer.xr.enabled = false; scene.background = null;
  renderer.setRenderTarget(sunShadowRT);
  renderer.clear(true, true, false);
  renderer.render(scene, sunCam);
  renderer.setRenderTarget(prevTarget);
  renderer.xr.enabled = xr; scene.background = bg;
  for (const [o, m] of swapped) o.material = m;
  for (const o of hidden) o.visible = true;
  // world -> the map's clip space ([-1, 1] across, depth [-1, 1])
  shared.sunShadowMatrix.value.multiplyMatrices(sunCam.projectionMatrix, sunCam.matrixWorldInverse);
  shared.sunShadow.value = sunShadowRT.depthTexture;
  const texel = 2 * SHADOW_R / SHADOW_SIZE;
  shared.sunShadowInfo.value.set(1, 1 / SHADOW_SIZE, 0.02 / (900 - 1) , texel * 1.5);
  state.shadowMs = performance.now() - t0;
}

// ------------------------------------------------------------------ winter: snow on the ground, snow falling
// The snow map: the site seen from straight above, once (a depth picture: whatever is highest at each spot).
// A surface is open to the sky where it is the highest thing there; floors under roofs and ground under
// overhangs get no snow, and flakes don't fall inside.
const SNOW_SIZE = 2048;
const snowRT = new THREE.WebGLRenderTarget(SNOW_SIZE, SNOW_SIZE, { depthBuffer: true, format: THREE.RedFormat });
snowRT.depthTexture = new THREE.DepthTexture(SNOW_SIZE, SNOW_SIZE, THREE.UnsignedIntType);
snowRT.depthTexture.compareFunction = THREE.LessEqualCompare;
snowRT.depthTexture.minFilter = snowRT.depthTexture.magFilter = THREE.LinearFilter;
shared.snowMap.value = snowRT.depthTexture;
const snowCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 100);
let snowMapFor = null;
// (glass counts here: skylights and glass roofs keep the snow off what's under them, and stop the flakes)
function snowDepthFor(m) { return m && (m.transparent || (m.defines && m.defines.GLASS)) ? depthSolid : depthFor(m); }                               // (the package it was drawn for)
function drawSnowMap() {
  if (!state.meta || !state.building.length) return;
  const t0 = performance.now();
  const box = new THREE.Box3(), b = new THREE.Box3(), size = new THREE.Vector3(), meshes = [...new Set(state.building)];
  for (const m of meshes) {
    const g = m.geometry; if (!g.boundingBox) g.computeBoundingBox();
    b.copy(g.boundingBox).applyMatrix4(m.matrixWorld); b.getSize(size);
    if (size.x < 200 && size.z < 200) box.union(b);                    // (not the huge aerial-photo map tiles)
  }
  if (box.isEmpty()) return;
  const c = box.getCenter(new THREE.Vector3()); box.getSize(size);
  const R = Math.min(260, Math.max(size.x, size.z) / 2 + 25);
  const top = box.max.y + 30, depth = top - (box.min.y - 40);
  snowCam.left = -R; snowCam.right = R; snowCam.top = R; snowCam.bottom = -R; snowCam.near = 0.5; snowCam.far = depth;
  snowCam.position.set(c.x, top, c.z); snowCam.up.set(0, 0, -1); snowCam.lookAt(c.x, top - 1, c.z);
  snowCam.updateMatrixWorld(true); snowCam.updateProjectionMatrix();
  const casters = new Set(meshes);
  for (const d of state.doors) d.obj.traverse((o) => { if (o.isMesh) casters.add(o); });
  for (const cell of state.doorCells || []) for (const m of cell.merged) casters.add(m);
  const swapped = [], hidden = [], shown = [];
  scene.traverse((o) => {
    if (o === scene || !(o.isMesh || o.isPoints || o.isLine || o.isSprite)) return;
    if (casters.has(o)) {
      swapped.push([o, o.material]); o.material = Array.isArray(o.material) ? o.material.map(snowDepthFor) : snowDepthFor(o.material);
      if (!o.visible && meshes.includes(o)) { o.visible = true; shown.push(o); }     // (small things hidden by distance count too)
    } else if (o.visible) { hidden.push(o); o.visible = false; }
  });
  const xr = renderer.xr.enabled, prevTarget = renderer.getRenderTarget(), bg = scene.background;
  renderer.xr.enabled = false; scene.background = null;
  renderer.setRenderTarget(snowRT);
  renderer.clear(true, true, false);
  renderer.render(scene, snowCam);
  renderer.setRenderTarget(prevTarget);
  renderer.xr.enabled = xr; scene.background = bg;
  for (const [o, m] of swapped) o.material = m;
  for (const o of hidden) o.visible = true;
  for (const o of shown) o.visible = false;
  shared.snowMatrix.value.multiplyMatrices(snowCam.projectionMatrix, snowCam.matrixWorldInverse);
  const texel = 2 * R / SNOW_SIZE;
  shared.snowInfo.value.set(1, 1 / SNOW_SIZE, 0.05 / depth, texel * 1.5);
  snowMapFor = state.pkg;
  report('winter', `snow map ${(2 * R).toFixed(0)} m across, ${(texel * 100).toFixed(0)} cm a pixel, ${(performance.now() - t0).toFixed(0)} ms`);
}
// Falling snow: flakes in a box round you that wraps as you move, drifting in a light wind; none indoors.
const FLAKES = 9000, FLAKE_BOX = new THREE.Vector3(26, 14, 26);
const snowFall = (() => {
  const g = new THREE.BufferGeometry(), seed = new Float32Array(FLAKES * 4);
  for (let i = 0; i < seed.length; i++) seed[i] = Math.random();
  g.setAttribute('seed', new THREE.BufferAttribute(seed, 4));
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(FLAKES * 3), 3));
  const m = new THREE.ShaderMaterial({
    uniforms: { ...shared, headPos: { value: new THREE.Vector3() }, boxSize: { value: FLAKE_BOX }, pxScale: { value: 700 } },
    vertexShader: /* glsl */`
      attribute vec4 seed; uniform vec3 headPos, boxSize; uniform float time, pxScale;
      varying float vA;
      ${snowGLSL}
      void main() {
        vec3 p = seed.xyz * boxSize;
        float k = seed.w;
        p.y -= time * (0.6 + k * 0.5);
        p.x += sin(time * 0.6 + k * 40.0) * 0.3 + time * 0.25;
        p.z += cos(time * 0.45 + k * 23.0) * 0.3;
        p = mod(p - headPos + boxSize * 0.5, boxSize) - boxSize * 0.5 + headPos;
        vec4 mv = viewMatrix * vec4(p, 1.0);
        float d = -mv.z;
        vA = skyOpen(p) * smoothstep(0.25, 0.7, d) * (1.0 - smoothstep(boxSize.x * 0.32, boxSize.x * 0.5, length(p.xz - headPos.xz)));
        gl_Position = vA < 0.02 || d < 0.05 ? vec4(2.0, 2.0, 2.0, 1.0) : projectionMatrix * mv;
        gl_PointSize = clamp(0.02 * (0.6 + k * 0.8) * pxScale * projectionMatrix[1][1] / max(d, 0.1), 1.0, 40.0);
      }`,
    fragmentShader: /* glsl */`
      ${common}
      uniform vec3 sunDir, sunColor, skyAmbient, wb; uniform float exposure;
      varying float vA;
      void main() {
        vec2 q = gl_PointCoord * 2.0 - 1.0; float r = dot(q, q);
        if (r > 1.0) discard;
        // lit from all round (flakes scatter light: they look white against the sky, not dark)
        vec3 E = sunColor * max(sunDir.y, 0.25) * 0.9 + skyAmbient * 3.14159 * 2.5;
        gl_FragColor = vec4(finish(vec3(0.95) * E / 3.14159, exposure, wb), (1.0 - r * r) * vA * 0.85);
      }`,
    transparent: true, depthWrite: false,
  });
  const pts = new THREE.Points(g, m);
  pts.frustumCulled = false; pts.renderOrder = 4; pts.visible = false;
  scene.add(pts);
  return pts;
})();
function updateWinter(head) {
  if (state.ready && snowMapFor !== state.pkg) drawSnowMap();            // (also says what's indoors, for the finishes)
  if (!state.winter) { snowFall.visible = false; return; }
  snowFall.visible = !state.live;
  snowFall.material.uniforms.headPos.value.copy(head);
  snowFall.material.uniforms.pxScale.value = renderer.xr.isPresenting ? 700 : renderer.domElement.height / 2;
}
function setWinter(on, quiet) {
  state.winter = !!on; shared.winter.value = on ? 1 : 0;
  localStorage.setItem('winter', on ? 'on' : 'off');
  for (const b of document.querySelectorAll('#season button')) b.classList.toggle('on', (b.dataset.w === '1') === state.winter);
  if (on && renderer.xr.isPresenting) stream.disconnect();              // (the Mac's picture has no snow: the headset draws it)
  if (!quiet) showToast(on ? 'Winter' : 'Summer');
}
for (const b of document.querySelectorAll('#season button')) b.onclick = () => setWinter(b.dataset.w === '1');

// A tiny 32 x 32 view in plain linear light, every 0.3 s: its log-average brightness sets the exposure.
const probeRT = new THREE.WebGLRenderTarget(32, 32, { type: THREE.FloatType, depthBuffer: true });
const probeCam = new THREE.PerspectiveCamera(90, 1, 0.05, 6000);
const probePixels = new Float32Array(32 * 32 * 4);
let probeT = 0, exposureTarget = null;
let probeBusy = false;
function measureExposure() {
  if (probeBusy) return;
  const src = renderer.xr.isPresenting ? renderer.xr.getCamera() : camera;
  src.updateMatrixWorld(true);
  probeCam.position.setFromMatrixPosition(src.matrixWorld);
  probeCam.quaternion.setFromRotationMatrix(src.matrixWorld);
  probeCam.updateMatrixWorld(true);
  const xr = renderer.xr.enabled;
  renderer.xr.enabled = false;
  shared.probe.value = 1;
  const grass = state.grassOn; state.grassOn = false;
  const glowWas = glowMesh && glowMesh.visible; if (glowMesh) glowMesh.visible = false;
  const snowWas = snowFall.visible; snowFall.visible = false;
  // (only the big surfaces: the tiny 32 x 32 view doesn't need furniture or plants, and drawing them all again
  // every few seconds made a small stutter)
  const hid = [];
  for (const a of state.smallAreas) if (a.mesh.visible) { a.mesh.visible = false; hid.push(a.mesh); }
  for (const c of state.plantCells) for (const m of [...c.near, ...(c.far || [])]) if (m.visible) { m.visible = false; hid.push(m); }
  const prevTarget = renderer.getRenderTarget();      // in VR this is the headset's own framebuffer: put it back
  renderer.setRenderTarget(probeRT);
  renderer.render(scene, probeCam);
  renderer.setRenderTarget(prevTarget);
  state.grassOn = grass;
  for (const m of hid) m.visible = true;
  if (glowMesh) glowMesh.visible = glowWas;
  snowFall.visible = snowWas;
  shared.probe.value = 0;
  renderer.xr.enabled = xr;
  // read it back without stalling the headset (waiting for the GPU every time caused a stutter)
  probeBusy = true;
  renderer.readRenderTargetPixelsAsync(probeRT, 0, 0, 32, 32, probePixels)
    .then(useProbe, () => {}).finally(() => { probeBusy = false; });
}
function useProbe() {
  if (!probePixels.some((v) => v > 0)) return;       // (couldn't read the probe: keep the current exposure)
  let sum = 0, wsum = 0;
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = (y * 32 + x) * 4;
    const l = Math.max(1e-4, probePixels[i] * 0.2126 + probePixels[i + 1] * 0.7152 + probePixels[i + 2] * 0.0722);
    const dx = x / 31 - 0.5, dy = y / 31 - 0.5, w = Math.exp(-(dx * dx + dy * dy) * 6);
    sum += Math.log(l) * w; wsum += w;
  }
  exposureTarget = Math.min(16, Math.max(0.35, 0.2 / Math.exp(sum / wsum)));
}

// the character's pose from your head and hands; lit by the baked light on the floor under you
function updateCharacter(dt, head) {
  const presenting = renderer.xr.isPresenting;
  for (const h of hands) { h.handModel.visible = h.ctrlModel.visible = !character.state.on; }
  if (window.__charTest) { character.update(window.__charTest(), dt); return; }      // (design check from outside)
  if (!presenting || !state.meta) { character.update(null, dt); myHands.update(hands, false); return; }
  lmProbeT += dt;
  if (lmProbeT > 0.25) {
    lmProbeT = 0;
    raycaster.set(head, new THREE.Vector3(0, -1, 0)); raycaster.far = 4;
    const hit = raycaster.intersectObjects(state.colliders, false)[0];
    raycaster.far = Infinity;
    character.uniforms.lmAt.value.set(hit && hit.uv1 ? hit.uv1.x : -1, hit && hit.uv1 ? hit.uv1.y : -1);
  }
  const f = camera.getWorldDirection(new THREE.Vector3());
  const wrists = myHands.update(hands, character.state.on);
  const arms = [];
  for (const h of hands) {
    if (!h.source) continue;
    const side = h.source.handedness === 'left' ? -1 : 1;
    const w = wrists[h.source.handedness];
    if (w) arms.push({ side, wrist: w });
  }
  character.update({ head, headYaw: Math.atan2(-f.x, -f.z), floorY: rig.position.y, arms }, dt);
}

const clock = new THREE.Clock();
let frames = 0, fpsT = 0, pendingStart = false, lastReport = -10;
// Mac-powered VR: the Mac draws the view (full quality) while frames arrive; the headset's own model otherwise
const stream = createStream({ THREE, renderer, scene, base, report: (k, m) => report(k, m) });
if (window.avrClient) stream.setEnabled(false, true);                   // (no Mac to stream from on a client website)
stream.onGiveUp = () => showToast('Mac rendering off: network too slow');
let wasLive = false;
function setLive(live) {
  state.live = live;
  if (live === wasLive) return;
  wasLive = live;
  for (const o of state.localObjs) o.visible = !live;
  skyMesh.visible = !live;
  showToast(live ? 'Mac rendering' : 'Headset rendering');
}
// problems on the headset are sent to the Mac (headset/headset.log), since there's no console to see in VR
const reported = new Set();
const CLIENT = !!window.avrClient;              // (a client website: no Mac server to talk to)
function report(kind, msg) {
  if (CLIENT) return;
  try { fetch(base + 'api/log', { method: 'POST', body: `[${kind}] ${msg}` }); } catch (e) { /* ignore */ }
}
function step(name, fn) {
  try { fn(); } catch (e) {
    const k = name + e.message;
    if (!reported.has(k)) { reported.add(k); console.error(e); report('error', `${name}: ${e.message} ${(e.stack || '').split('\n').slice(0, 3).join(' | ')}`); }
  }
}
addEventListener('error', (e) => report('error', `${e.message} @ ${e.filename}:${e.lineno}`));
addEventListener('unhandledrejection', (e) => report('error', `promise: ${e.reason && (e.reason.stack || e.reason.message || e.reason)}`));
renderer.setAnimationLoop((t, xrFrame) => {
  const dt = Math.min(0.1, clock.getDelta());
  state.time += dt; shared.time.value = state.time;
  // each part guarded, so one failure can never stop the view being drawn
  step('move', () => {
    if (renderer.xr.isPresenting) {
      placePhaser(dt); updateXR(dt); updateShot(dt); step('juice', () => updateJuice(dt)); sendPose(dt);
      if (state.winter) setLive(false);                                     // (the Mac's picture has no snow)
      else setLive(stream.update(xrFrame, rig, { preset: state.preset && state.preset.id, ev: +state.userExposure.toFixed(3), doors: doorStates() }));
    } else {
      setLive(false);
      arcMesh.visible = false; bolt.visible = false; shot.on = false;
      if (follow.on) updateFollow(dt); else updateDesktop(dt);
    }
  });
  step('doors', () => updateDoors(dt));
  step('start', () => { if (pendingStart && renderer.xr.isPresenting && camera.position.y > 0.5) { pendingStart = false; goToStart(); } });
  probeT += dt;
  step('exposure', () => { if (!state.live && probeT > (renderer.xr.isPresenting ? 2.5 : 0.3) && state.preset) { probeT = 0; measureExposure(); } });
  if (exposureTarget) { state.exposure += (exposureTarget - state.exposure) * (1 - Math.exp(-dt * 1.5)); applyExposure(); }
  const head = headWorld();
  skyMesh.position.copy(head);
  step('character', () => updateCharacter(dt, head));
  for (const g of state.grassCells) g.visible = !state.live && state.grassOn && perf.level < 3 && g.userData.centre.distanceTo(head) < 10;
  updatePlants(head);
  step('small', () => updateSmallAreas(dt, head));
  step('winter', () => updateWinter(head));
  step('game', () => updateGame(dt, head));
  step('robot', () => updateRobot(dt, head));
  step('perf', () => updatePerf(dt));
  step('shadow', () => updateSunShadow(dt, head));
  if (toastMesh.visible && performance.now() > toastUntil) toastMesh.visible = false;
  renderer.render(scene, camera);
  frames++; fpsT += dt;
  if (fpsT > 1) { window.__fps = frames / fpsT; frames = 0; fpsT = 0; }
  if (renderer.xr.isPresenting && state.time - lastReport > 5) { lastReport = state.time; report('vr', `fps ${(window.__fps || 0).toFixed(0)} q${perf.level} draws ${renderer.info.render.calls} tris ${renderer.info.render.triangles} ${stream.stats()} exposure ${state.exposure.toFixed(2)} head ${head.toArray().map((v) => v.toFixed(1))}`); }
});

addEventListener('resize', () => { camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); renderer.setSize(innerWidth, innerHeight); });

// ------------------------------------------------------------------ start
$('vr').onclick = async () => {
  if (renderer.xr.isPresenting) return renderer.xr.getSession().end();
  report('vr', `enter VR: package ${state.meta ? 'loaded' : 'NOT loaded'}, preset ${state.preset && state.preset.id}${state.winter ? ', winter' : ''}, ${navigator.userAgent}`);
  const session = await navigator.xr.requestSession('immersive-vr', { optionalFeatures: ['local-floor', 'hand-tracking'] });
  report('vr', `session started: ${session.enabledFeatures ? session.enabledFeatures.join(',') : '?'} layers ${!!session.renderState.layers}`);
  camera.position.set(0, 0, 0); camera.rotation.set(0, 0, 0);
  // lighter on the Quest: 85 % resolution and fixed foveated rendering (the edges of the view at lower detail)
  renderer.xr.setFramebufferScaleFactor(perf.scale);
  await renderer.xr.setSession(session);
  renderer.xr.setFoveation(perf.foveation);
  // the headset re-centring itself (tracking lost and found, or the Meta button held) moves you: log it
  try { renderer.xr.getReferenceSpace().addEventListener('reset', () => report('jump', 'headset tracking reset / re-centred (not the phaser)')); } catch (e) { /* ignore */ }
  pendingStart = true;                      // once the headset reports your head height
  session.addEventListener('end', () => { stream.disconnect(); setLive(false); camera.position.set(0, 1.65, 0); goToStart(); });
};

if (new URLSearchParams(location.search).has('follow')) setTimeout(() => setFollow(true), 0);
{ const q = new URLSearchParams(location.search).get('winter'); setWinter(q !== null ? q !== '0' && q !== 'off' : localStorage.getItem('winter') === 'on', true); }
window.__avr = { robot, get glassPlanes() { return glassPlanes; }, pickGlass, updateRobot, game, startGame, stopGame, gameShootRay, person, togglePerson, arrive, updateJuice, ripples, blinkMesh, tipGlow, toggleDoor, updateDoors, stream, THREE, scene, rig, camera, renderer, state, setPreset, goToStart, hands, menuAction, character, phaser, shot, arcMesh, realism, get menuRects() { return menuRects; }, applyRealism, shared, get glowMesh() { return glowMesh; } };

(async () => {
  try {
    if (navigator.xr) navigator.xr.isSessionSupported('immersive-vr').then((ok) => { if (!ok) $('vr').textContent = 'VR not available in this browser'; });
    const list = await (await fetch(base + 'api/exports')).json();
    if (!list.length) { status('No headset packages yet: in the Mac app choose Headset › Prepare for Headset.'); return; }
    const sel = $('exports');
    for (const e of list) { const o = document.createElement('option'); o.value = e.path; o.textContent = e.name; sel.appendChild(o); }
    sel.onchange = () => { location.search = '?export=' + encodeURIComponent(sel.value); };
    const want = new URLSearchParams(location.search).get('export');
    if (want) sel.value = want;
    await openPackage(sel.value);
  } catch (e) { status('Could not load: ' + e.message); console.error(e); }
})();
