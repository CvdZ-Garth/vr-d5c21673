// Builds the ray-test structure (BVH) for the laser, jumping and floor checks in the background, so the
// headset never freezes while a big model loads. Gets positions + triangle indices, returns the BVH in
// three-mesh-bvh's serialised form (the main page re-attaches it with MeshBVH.deserialize).

import { MeshBVH, CENTER } from 'https://cdn.jsdelivr.net/npm/three-mesh-bvh@0.8.3/+esm';
import { BufferGeometry, BufferAttribute } from 'https://cdn.jsdelivr.net/npm/three@0.170.0/+esm';

onmessage = ({ data }) => {
  try {
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(data.position, 3, false));
    g.setIndex(new BufferAttribute(data.index, 1, false));
    const bvh = new MeshBVH(g, { strategy: CENTER, maxLeafTris: 10 });
    const s = MeshBVH.serialize(bvh, { cloneBuffers: false });
    postMessage({ ok: true, bvh: s }, [...s.roots, s.index.buffer]);
  } catch (e) {
    postMessage({ ok: false, error: String(e && e.message || e) });
  }
};
