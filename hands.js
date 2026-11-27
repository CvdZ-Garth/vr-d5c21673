// Your hands: the official WebXR hand models (W3C WebXR Input Profiles "generic-hand", MIT licence),
// skinned with a bone per tracked joint, restyled to match the cartoon character: cel shading lit by the
// baked light where you stand, and a bold outline.
//
//   Hand tracking: every bone follows your real joint, so the fingers do exactly what yours do.
//   Controllers:   the same hand wraps round the controller; the index finger lifts off the trigger and
//                  presses it, the thumb rests or moves onto the stick / buttons, the grip fingers squeeze
//                  (from the controller's touch sensors).

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const PROFILE = 'https://cdn.jsdelivr.net/npm/@webxr-input-profiles/assets@1.0/dist/profiles/generic-hand/';
export const JOINTS = ['wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'];
for (const f of ['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'])
  JOINTS.push(`${f}-metacarpal`, `${f}-phalanx-proximal`, `${f}-phalanx-intermediate`, `${f}-phalanx-distal`, `${f}-tip`);

export function createHands(shared, common, lmAt) {
  const loader = new GLTFLoader().setPath(PROFILE);
  const skin = new THREE.Color(0xe3a27a);

  function toonMaterial(color = skin) {
    const m = new THREE.MeshToonMaterial({ color });
    m.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, { lightmap: shared.lightmap, lmRange: shared.lmRange, exposure: shared.exposure, wb: shared.wb,
                                   sunDir: shared.sunDir, skyAmbient: shared.skyAmbient, probe: shared.probe, lmAt });
      sh.fragmentShader = common + `
        uniform sampler2D lightmap; uniform vec2 lmAt; uniform float lmRange, exposure; uniform vec3 wb, sunDir, skyAmbient;
      ` + sh.fragmentShader.replace('#include <opaque_fragment>', `
        vec3 E = lmAt.x >= 0.0 ? rgbm(texture2D(lightmap, lmAt), lmRange) : skyAmbient * 3.14159;
        vec3 kv = normalize((viewMatrix * vec4(normalize(mix(vec3(0.0, 1.0, 0.0), sunDir, 0.55)), 0.0)).xyz);
        float d = dot(normal, kv);
        float tone = d > 0.45 ? 1.0 : d > -0.1 ? 0.8 : 0.6;
        float rim = smoothstep(0.62, 0.7, 1.0 - max(normal.z, 0.0)) * 0.22;
        gl_FragColor = vec4(finish(diffuseColor.rgb * E / 3.14159 * (tone * 0.92 + rim), exposure, wb), 1.0);
      `).replace('#include <tonemapping_fragment>', '').replace('#include <colorspace_fragment>', '');   // (already encoded above)
    };
    return m;
  }
  function outlineMaterial() {
    const m = new THREE.MeshBasicMaterial({ color: 0x1a120c, side: THREE.BackSide });
    m.onBeforeCompile = (sh) => {
      // (skinned hands have objectNormal; plain meshes like the phaser use the vertex normal)
      sh.vertexShader = sh.vertexShader.replace('#include <project_vertex>',
        '#ifdef USE_SKINNING\n transformed += normalize(objectNormal) * 0.0017;\n#else\n transformed += normalize(normal) * 0.0017;\n#endif\n#include <project_vertex>');
    };
    return m;
  }

  const hands = { left: null, right: null };
  for (const side of ['left', 'right']) {
    loader.load(`${side}.glb`, (g) => {
      const root = g.scene.children[0] || g.scene;
      const bones = {};
      for (const n of JOINTS) bones[n] = root.getObjectByName(n) || null;
      root.traverse((o) => {
        if (!o.isSkinnedMesh) return;
        o.material = toonMaterial();
        o.frustumCulled = false;
        const line = new THREE.SkinnedMesh(o.geometry, outlineMaterial());
        line.bind(o.skeleton, o.bindMatrix);
        line.frustumCulled = false;
        o.parent.add(line);
      });
      root.visible = false;
      hands[side] = { root, bones, parent: null };
    });
  }

  // ---- a hand holding a controller, built in grip space ----------------------------------------------
  // Canonical hand frame H: wrist at the origin, fingers along -Z, back of the hand +Y, thumb towards
  // -X (right hand) / +X (left). It's turned so the handle (the grip's Z axis) runs across the fingers.
  const V = THREE.Vector3;
  function gripJoints(side, curl) {
    const ts = side === 'right' ? -1 : 1;             // thumb side
    const P = [];
    const fingerX = [0.026, 0.008, -0.01, -0.026].map((x) => x * ts);
    const lens = [[0.066, 0.042, 0.025, 0.022], [0.068, 0.047, 0.029, 0.024], [0.064, 0.044, 0.027, 0.022], [0.06, 0.034, 0.02, 0.02]];
    P.push(new V(0, 0, 0));                            // wrist
    // thumb: out to the side and forward, curling across the top
    const tc = curl.thumb;
    let tp = new V(0.02 * ts, -0.008, -0.025), td = new V(0.6 * ts, -0.15, -0.78).normalize();
    P.push(tp.clone());
    for (const L of [0.038, 0.032, 0.026]) {
      td.applyAxisAngle(new V(0, 1, 0), -ts * 0.45 * tc).applyAxisAngle(new V(1, 0, 0), -0.25 * tc).normalize();
      tp = tp.clone().addScaledVector(td, L); P.push(tp.clone());
    }
    const curls = [curl.index, curl.grip, curl.grip, curl.grip];
    for (let f = 0; f < 4; f++) {
      const meta = new V(fingerX[f] * 0.5, 0, -0.02);
      P.push(meta.clone());
      let p = new V(fingerX[f], 0.004, -lens[f][0]), d = new V(fingerX[f] * 0.6, 0, -1).normalize();
      P.push(p.clone());
      for (let k = 1; k < 4; k++) {
        d.applyAxisAngle(new V(1, 0, 0), -1.25 * curls[f] * (k === 1 ? 1.0 : 0.85)).normalize();
        p = p.clone().addScaledVector(d, lens[f][k]); P.push(p.clone());
      }
    }
    return P;
  }
  // orientations: -Z along the bone towards the next joint, +Y out of the back of the hand
  const NEXT = {};
  for (let i = 0; i < JOINTS.length; i++) {
    const n = JOINTS[i];
    if (n === 'wrist') NEXT[i] = 15;                   // towards the middle finger knuckle
    else if (n.endsWith('-tip')) NEXT[i] = -1;
    else NEXT[i] = i + 1;
  }
  function orient(P, dorsal) {
    const Q = [];
    for (let i = 0; i < P.length; i++) {
      const j = NEXT[i] >= 0 ? NEXT[i] : i - 1;
      const z = (NEXT[i] >= 0 ? P[i].clone().sub(P[j]) : P[j].clone().sub(P[i])).normalize();
      const x = new V().crossVectors(dorsal, z).normalize();
      const y = new V().crossVectors(z, x);
      Q.push(new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, y, z)));
    }
    return Q;
  }
  // H frame -> grip space: the handle runs up the grip's Y axis (thumb on top), the back of the hand faces
  // outwards, fingers wrap forwards (-Z) round the handle
  function gripFrame(side) {
    const r = side === 'right';
    const xH = new V(0, r ? -1 : 1, 0);               // thumb side (-X right / +X left) -> up
    const yH = new V(r ? 1 : -1, 0, 0);               // back of the hand -> outwards
    const zH = new V().crossVectors(xH, yH);
    const m = new THREE.Matrix4().makeBasis(xH, yH, zH);
    m.setPosition(new V(0, 0, 0).sub(new V(0, -0.035, -0.07).applyMatrix4(new THREE.Matrix4().extractRotation(m))));   // handle through the curled fingers
    return m;
  }

  /** Each frame. xrHands: the player's hand records ({ source, hand, grip }). Returns wrist positions (world). */
  function update(xrHands, on) {
    const wrists = {};
    for (const h of xrHands) {
      if (!h.source) continue;
      const side = h.source.handedness;
      const H = hands[side];
      if (!H) continue;
      const tracked = !!h.source.hand;
      const parent = tracked ? h.hand : (h.holdFrame || h.grip);     // (holding the phaser: the fist closes round its grip)
      if (H.parent !== parent) { parent.add(H.root); H.parent = parent; H.root.position.set(0, 0, 0); H.root.quaternion.identity(); }
      H.root.visible = on;
      if (!on) continue;
      if (tracked) {
        for (const n of JOINTS) {
          const b = H.bones[n], j = h.hand.joints[n];
          if (b && j && j.visible) { b.position.copy(j.position); b.quaternion.copy(j.quaternion); }
        }
      } else {
        const gp = h.source.gamepad, btn = (i) => (gp && gp.buttons[i]) || { pressed: false, touched: false, value: 0 };
        const trig = btn(0), squeeze = btn(1);
        const thumbOn = btn(3).touched || btn(4).touched || btn(5).touched || btn(3).pressed;
        const curl = { index: trig.touched || trig.pressed ? 0.55 + 0.45 * trig.value : 0.22,
                       grip: 0.72 + 0.28 * squeeze.value, thumb: thumbOn ? 0.85 : 0.35 };
        const P = gripJoints(side, curl), Q = orient(P, new V(0, 1, 0));
        const F = gripFrame(side), FQ = new THREE.Quaternion().setFromRotationMatrix(F);
        JOINTS.forEach((n, i) => {
          const b = H.bones[n];
          if (!b) return;
          b.position.copy(P[i]).applyMatrix4(F);
          b.quaternion.copy(FQ).multiply(Q[i]);
        });
      }
      const wb = H.bones.wrist;
      if (wb) { wb.updateWorldMatrix(true, false); wrists[side] = wb.getWorldPosition(new V()); }
    }
    return wrists;
  }
  return { update, hands, toonMaterial, outlineMaterial };
}
