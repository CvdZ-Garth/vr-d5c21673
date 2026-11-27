// The phaser in your right hand: the model in phaser-model.glb (a Voyager-style type-2 phaser), drawn in the
// same cel-shaded style as the hands (its own texture, the scene's light, a thin outline).
//
// Phaser coordinates (metres): the barrel along -Z (forward), +Y up (the top of the head, the display side up);
// the emitter tip at the origin, so the beam starts there. HOLD is where your palm closes around the grip.

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// measured on the model: the head runs 9 cm back from the tip, then the ribbed grip curves down and back to 18.5 cm.
// The hand closes 12 cm behind the tip (the phaser sits 2 cm further back towards you than the grip's middle).
export const HOLD = new THREE.Vector3(0, -0.013, 0.12);       // (the grip's centre line at 12 cm)

// the model as delivered: its barrel points along (0.039, -0.044, 0), the convex top along the perpendicular,
// the emitter's centre at TIP (all in the file's own space after its node transforms)
const FWD = new THREE.Vector3(0.039, -0.044, 0).normalize();
const UP = new THREE.Vector3(-FWD.y, FWD.x, 0);
const RIGHT = new THREE.Vector3().crossVectors(FWD, UP);
const TIP = new THREE.Vector3(0.17733, 0.04505, -0.02548);

export function createPhaser(toonMaterial, outlineMaterial, url = 'phaser-model.glb') {
  const g = new THREE.Group();
  g.name = 'phaser';
  const tip = new THREE.Object3D();                       // the emitter (the beam starts here)
  g.add(tip);
  g.userData.tip = tip;
  // where a drawn hand closes round the grip (for controllers): the handle runs up its +Y (the grip slopes
  // down and back ~40 degrees from the barrel), the back of the hand faces +X (outwards), fingers wrap to -Z
  const hold = new THREE.Object3D();
  const gy = new THREE.Vector3(0, 0.634, -0.773), gx = new THREE.Vector3(1, 0, 0), gz = new THREE.Vector3().crossVectors(gx, gy);
  hold.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(gx, gy, gz));
  hold.position.copy(HOLD);
  g.add(hold);
  g.userData.hold = hold;

  new GLTFLoader().load(new URL(url, import.meta.url).href, (gltf) => {
    const model = gltf.scene;
    model.updateMatrixWorld(true);
    // turn the file's space into phaser space: rows = right, up, back; the tip to the origin
    const rot = new THREE.Matrix4().makeBasis(RIGHT, UP, FWD.clone().negate()).transpose();
    const fix = new THREE.Matrix4().multiplyMatrices(rot, new THREE.Matrix4().makeTranslation(-TIP.x, -TIP.y, -TIP.z));
    const outline = outlineMaterial();
    const holder = new THREE.Group();
    model.traverse((o) => {
      if (!o.isMesh) return;
      const geo = o.geometry.clone().applyMatrix4(new THREE.Matrix4().multiplyMatrices(fix, o.matrixWorld));
      geo.computeBoundingSphere();
      const mat = toonMaterial(new THREE.Color(0xffffff));
      const src = Array.isArray(o.material) ? o.material[0] : o.material;
      if (src.map) { mat.map = src.map; mat.map.colorSpace = THREE.SRGBColorSpace; }
      mat.side = THREE.DoubleSide;
      const m = new THREE.Mesh(geo, mat);
      m.add(new THREE.Mesh(geo, outline));                // the cartoon outline, like the hands
      m.frustumCulled = false;
      holder.add(m);
    });
    g.add(holder);
  }, undefined, (e) => console.error('phaser model', e));
  return g;
}
