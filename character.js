// Your character in VR: a cartoon starship engineering officer (an original design: gold tunic, black
// shoulder yoke and collar, black trousers and boots, two rank pips and a plain oval badge; not any real
// character or insignia).
//
// Look: cel shading (three flat tones + a rim light), bold dark outlines (inverted hulls), tapered limbs
// with round joints, big friendly hands. It is lit by the light baked into the floor where you stand,
// so it is dim indoors and sunlit outside, like everything else.
// Drives: head (body under you, turning after your head), tracked hands (all 25 joints: palm, fingers,
// thumb) or controllers (a mitten wrapped round the handle), two-bone arms with worked-out elbows.

import * as THREE from 'three';

const MAX = 220;                                  // parts per shape
const OUTLINE = 0.006;                            // outline thickness (m)
const COL = {
  tunic: new THREE.Color(0xd9a21b), tunicDark: new THREE.Color(0xb07f10), black: new THREE.Color(0x1b1b20),
  skin: new THREE.Color(0xe3a27a), knuckle: new THREE.Color(0xd8956e), sole: new THREE.Color(0x3a2a1f),
  badge: new THREE.Color(0xf0cf63), pip: new THREE.Color(0xe9c94e),
};
const HAND = ['wrist', 'thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'];
for (const f of ['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'])
  HAND.push(`${f}-metacarpal`, `${f}-phalanx-proximal`, `${f}-phalanx-intermediate`, `${f}-phalanx-distal`, `${f}-tip`);

export function createCharacter(scene, shared, common) {
  // cel-shaded material, lit by the baked light under you (lmAt) like the rest of the model
  const uniforms = { ...shared, lmAt: { value: new THREE.Vector2(-1, -1) } };
  const toon = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: /* glsl */`
      varying vec3 vN; varying vec3 vCol; varying vec3 vWorld;
      void main() {
        mat4 m = modelMatrix * instanceMatrix;
        vec4 w = m * vec4(position, 1.0);
        vWorld = w.xyz; vN = normalize(mat3(m) * normal); vCol = instanceColor;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */`
      ${common}
      uniform sampler2D lightmap; uniform vec2 lmAt; uniform float lmRange, exposure; uniform vec3 wb, sunDir, skyAmbient;
      varying vec3 vN; varying vec3 vCol; varying vec3 vWorld;
      void main() {
        vec3 n = normalize(vN);
        vec3 v = normalize(cameraPosition - vWorld);
        vec3 E = lmAt.x >= 0.0 ? rgbm(texture2D(lightmap, lmAt), lmRange) : skyAmbient * 3.14159;
        vec3 key = normalize(mix(vec3(0.0, 1.0, 0.0), sunDir, 0.55));
        float d = dot(n, key);
        float tone = d > 0.45 ? 1.0 : d > -0.1 ? 0.78 : 0.58;           // three flat tones
        float rim = smoothstep(0.62, 0.7, 1.0 - max(dot(n, v), 0.0)) * 0.22;
        vec3 c = vCol * E / 3.14159 * (tone * 0.92 + rim);
        gl_FragColor = vec4(finish(c, exposure, wb), 1.0);
      }`,
  });
  const ink = new THREE.MeshBasicMaterial({ color: 0x1a120c, side: THREE.BackSide });

  const shapes = {
    sph: new THREE.SphereGeometry(1, 28, 18),
    cyl: new THREE.CylinderGeometry(1, 1, 1, 24, 1, true),
    cone: new THREE.CylinderGeometry(0.78, 1, 1, 24, 1, true),          // tapered limb: thinner at the far end
  };
  const meshes = {};
  for (const [k, g] of Object.entries(shapes)) {
    const m = new THREE.InstancedMesh(g, toon, MAX), o = new THREE.InstancedMesh(g, ink, MAX);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(MAX * 3), 3);
    for (const x of [m, o]) { x.frustumCulled = false; x.count = 0; x.renderOrder = 5; scene.add(x); }
    meshes[k] = { m, o, n: 0 };
  }

  const V = THREE.Vector3, M = new THREE.Matrix4(), Q = new THREE.Quaternion(), S = new V(), D = new V(), MID = new V();
  const Y = new V(0, 1, 0), QI = new THREE.Quaternion();
  function put(kind, p, q, sx, sy, sz, col) {
    const s = meshes[kind];
    if (s.n >= MAX) return;
    s.m.setMatrixAt(s.n, M.compose(p, q, S.set(sx, sy, sz)));
    s.m.setColorAt(s.n, col);
    s.o.setMatrixAt(s.n, M.compose(p, q, S.set(sx + OUTLINE, sy + (kind === 'sph' ? OUTLINE : 0), sz + OUTLINE)));
    s.n++;
  }
  const ball = (p, r, col, sx = 1, sy = 1, sz = 1, q = QI) => put('sph', p, q, r * sx, r * sy, r * sz, col);
  function limb(a, b, r, col, kind = 'cyl', r2 = r) {        // a tube from a to b (cone: r at a, r2 ~ 0.78 r at b)
    const len = D.subVectors(b, a).length();
    if (len < 1e-4) return;
    Q.setFromUnitVectors(Y, D.multiplyScalar(1 / len));
    MID.addVectors(a, b).multiplyScalar(0.5);
    put(kind, MID, Q, r, len, r, col);                         // (cone: the geometry's wide end sits at a)
  }
  function elbowAt(sh, wr, side, fwd, right, a = 0.29, b = 0.27) {   // two-bone arm, elbow down and out
    const d = wr.clone().sub(sh);
    let len = d.length();
    if (len < 1e-3) return sh.clone();
    const dir = d.divideScalar(len);
    len = Math.min(len, a + b - 1e-3);
    const x = (a * a - b * b + len * len) / (2 * len), h = Math.sqrt(Math.max(0, a * a - x * x));
    const pole = new V(0, -1, 0).addScaledVector(right, 0.55 * side).addScaledVector(fwd, -0.25);
    pole.addScaledVector(dir, -pole.dot(dir)).normalize();
    return sh.clone().addScaledVector(dir, x).addScaledVector(pole, h);
  }

  let bodyYaw = null;
  const state = { on: true };

  /** pose: { head: Vector3, headYaw, floorY, arms: [{ side: -1|1, joints?: Vector3[25], grip?: {p, q} }] } */
  function update(pose, dt) {
    for (const s of Object.values(meshes)) s.n = 0;
    if (state.on && pose) build(pose, dt);
    for (const s of Object.values(meshes)) {
      s.m.count = s.o.count = s.n;
      s.m.instanceMatrix.needsUpdate = s.o.instanceMatrix.needsUpdate = true;
      s.m.instanceColor.needsUpdate = true;
    }
  }

  function build(pose, dt) {
    // the body turns after your head, smoothly, once you look more than ~35 degrees away
    if (bodyYaw === null) bodyYaw = pose.headYaw;
    let diff = Math.atan2(Math.sin(pose.headYaw - bodyYaw), Math.cos(pose.headYaw - bodyYaw));
    const follow = Math.abs(diff) > 0.6 ? 6 : 1.5;
    bodyYaw += diff * Math.min(1, dt * follow);
    const yaw = bodyYaw;
    const fwd = new V(-Math.sin(yaw), 0, -Math.cos(yaw)), right = new V(Math.cos(yaw), 0, -Math.sin(yaw));
    const yq = new THREE.Quaternion().setFromAxisAngle(Y, yaw);
    const head = pose.head, floorY = pose.floorY;
    const C = COL;
    const at = (base, x, y, z) => base.clone().addScaledVector(right, x).add(new V(0, y, 0)).addScaledVector(fwd, z);

    // spine: neck behind your eyes (so you can see your own front and feet), chest, waist, hips
    const neck = new V(head.x, Math.max(floorY + 1.0, head.y - 0.27), head.z).addScaledVector(fwd, -0.15);
    const height = neck.y - floorY;                     // works when you sit or crouch too
    const chest = at(neck, 0, -0.17, 0.03);
    const waist = at(neck, 0, -Math.min(0.48, height * 0.33), 0.03);
    const hip = at(waist, 0, -0.12, 0);

    ball(at(neck, 0, 0.05, 0), 0.045, C.skin, 1, 1.1, 1);                                  // neck
    ball(at(neck, 0, 0.0, -0.01), 0.062, C.black, 1.2, 0.45, 1.0, yq);                     // high black collar
    ball(chest, 0.14, C.tunic, 1.16, 0.92, 0.84, yq);                                      // gold chest, out in front
    ball(at(chest, 0, 0.05, -0.04), 0.142, C.black, 1.18, 0.5, 0.64, yq);                  // black shoulder yoke, over the back
    limb(chest, waist, 0.128, C.tunic, 'cone');                                            // tunic narrowing to the waist
    ball(waist, 0.113, C.tunic, 1.12, 0.6, 0.85, yq);
    limb(waist, hip, 0.112, C.tunicDark);                                                  // tunic hem
    ball(at(hip, 0, -0.02, 0), 0.118, C.black, 1.12, 0.62, 0.9, yq);                       // trousers top
    ball(at(chest, -0.07, -0.005, 0.105), 0.019, C.badge, 0.8, 1.15, 0.38, yq);            // plain oval badge (left chest)
    for (let k = 0; k < 2; k++) ball(at(neck, 0.035 + k * 0.022, -0.012, 0.06), 0.0075, C.pip);   // rank pips on the collar

    // legs: trousers to tall boots with soles
    for (const s of [-1, 1]) {
      const top = at(hip, 0.072 * s, -0.06, 0);
      const ankle = new V(top.x, floorY + 0.08, top.z).addScaledVector(right, 0.012 * s).addScaledVector(fwd, 0.03);
      const knee = top.clone().lerp(ankle, 0.52).addScaledVector(fwd, 0.035);
      limb(top, knee, 0.062, C.black, 'cone'); ball(knee, 0.05, C.black);
      limb(knee, ankle, 0.056, C.black, 'cone');
      const toe = ankle.clone().addScaledVector(fwd, 0.07).add(new V(0, -0.045, 0));
      ball(toe, 0.062, C.black, 0.85, 0.6, 1.55, yq);                                     // chunky boot
      ball(toe.clone().add(new V(0, -0.028, 0)), 0.062, C.sole, 0.9, 0.18, 1.6, yq);      // sole
    }

    // arms and hands
    for (const arm of pose.arms) {
      const s = arm.side;
      const shoulder = at(chest, 0.165 * s, 0.035, -0.005);
      let wrist;
      if (arm.wrist) {
        wrist = arm.wrist;                                 // the skinned WebXR hand is drawn by hands.js
      } else if (arm.joints) {
        const J = arm.joints;
        wrist = J[0];
        // palm: from the wrist to the middle knuckle, as wide as the knuckles
        const knuckleA = J[6], knuckleB = J[21], mid = J[11];       // index / pinky / middle knuckles (proximal joints)
        const palmC = wrist.clone().lerp(mid, 0.55);
        const up = mid.clone().sub(wrist).normalize();
        const across = knuckleB.clone().sub(knuckleA).normalize();
        const normal = new V().crossVectors(across, up).normalize();
        const basis = new THREE.Matrix4().makeBasis(across, up, normal);
        const pq = new THREE.Quaternion().setFromRotationMatrix(basis);
        const w = knuckleA.distanceTo(knuckleB);
        ball(palmC, 1, C.skin, w * 0.62 + 0.012, wrist.distanceTo(mid) * 0.58, 0.022, pq);
        // fingers: tapered segments between the tracked joints, round knuckles, round tips
        for (let f = 0; f < 5; f++) {
          const chain = f === 0 ? [1, 2, 3, 4] : [5 * f + 1, 5 * f + 2, 5 * f + 3, 5 * f + 4];
          const base = f === 0 ? 0.0135 : f === 4 ? 0.0105 : 0.0122;
          for (let k = 1; k < chain.length; k++) {
            const r = base * (1 - k * 0.08);
            limb(J[chain[k - 1]], J[chain[k]], r, C.skin, 'cone');
            ball(J[chain[k]], r * (k === chain.length - 1 ? 1.0 : 0.98), k === 1 ? C.knuckle : C.skin);
          }
          ball(J[chain[0]], base * 1.02, C.knuckle);
        }
        limb(wrist, J[1], 0.016, C.skin);                                                  // thumb root
      } else if (arm.grip) {
        // a cartoon mitten wrapped round the controller's handle
        const g = arm.grip.p, q = arm.grip.q;
        const gp = (x, y, z) => g.clone().add(new V(x, y, z).applyQuaternion(q));
        ball(gp(0.012 * -s, -0.004, 0.014), 0.047, C.skin, 1.05, 0.95, 1.25, q);
        for (let k = 0; k < 4; k++) ball(gp(0.031 * s, -0.012, -0.032 + k * 0.022), 0.018, C.skin);
        ball(gp(0.02 * -s, 0.03, -0.026), 0.017, C.skin, 1, 1, 1.6, q);
        wrist = gp(0, -0.006, 0.072);
      } else continue;
      const elbow = elbowAt(shoulder, wrist, s, fwd, right);
      ball(shoulder, 0.06, C.black);                                                        // yoke over the shoulder
      limb(shoulder, elbow, 0.041, C.tunic, 'cone'); ball(elbow, 0.034, C.tunic);
      const cuff = elbow.clone().lerp(wrist, 0.82);
      limb(elbow, cuff, 0.034, C.tunic, 'cone');
      ball(cuff, 0.033, C.tunic, 1, 0.45, 1);                                               // sleeve end
      limb(cuff, wrist, 0.024, C.skin);                                                     // wrist
    }
  }

  return { update, state, uniforms, HAND };
}
