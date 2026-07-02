import assert from 'node:assert/strict';
import { ManifoldSplitter } from '../src/processing/manifold-splitter.js';

const importModule = new Function('s', 'return import(s)');

let passed = 0;
let failed = 0;
const tests: Array<{ name: string; fn: () => Promise<void> | void }> = [];
function test(name: string, fn: () => Promise<void> | void) {
  tests.push({ name, fn });
}

// --- shared manifold-3d setup -----------------------------------------------
let Manifold: any;

/** Cylinder along +X, centred on the origin — same shape fitDowel's placeX builds. */
function placeAlongX(r: number, len: number) {
  return Manifold.cylinder(len, r, r, 16)
    .translate([0, 0, -len / 2])
    .rotate([0, 90, 0]);
}

// --- fitDowel: radius ladder ordering ----------------------------------------
//
// With holeRadius = 0.9 and a contour-shrunk sectionRadius = 0.7 * 0.9 = 0.63,
// the candidate radii are {0.63, 0.4914, 0.3465, 0.405}. fitDowel's contract is
// "pick the LARGEST dowel radius that stays embedded", and its hopeless-check
// assumes the last ladder entry is the smallest probe. Both require the ladder
// sorted descending.
//
// Geometry: a 1.68mm-thick plate. Probe = dowel radius + 0.5mm lateral margin,
// needing >= 96% embed:
//   r=0.63   -> probe 1.13mm  : ~18% pokes out  -> fails
//   r=0.4914 -> probe 0.9914mm: ~6-7% pokes out -> fails
//   r=0.405  -> probe 0.905mm : ~2.3% pokes out -> FITS
//   r=0.3465 -> probe 0.8465mm: fully embedded  -> fits
// The largest fitting radius is 0.405, so that is what fitDowel must return.
test('fitDowel returns the largest radius that fits (ladder sorted descending)', async () => {
  const plate = Manifold.cube([40, 40, 1.68], true);
  const splitter: any = new ManifoldSplitter();

  const fit = splitter.fitDowel(plate, 0.63, placeAlongX, { holeRadius: 0.9, holeDepth: 3 });

  plate.delete();
  assert.ok(fit, 'expected a dowel to fit in a 1.68mm plate');
  assert.ok(
    Math.abs(fit.radius - 0.405) < 1e-9,
    `expected largest fitting radius 0.405 (the 0.45*holeRadius floor), got ${fit.radius}`
  );
  assert.equal(fit.depth, 3, 'plate is wide, full depth should fit');
});

// --- fitDowel: hopeless-check must not reject on a small void ----------------
//
// The fast-path rejection compares embed RATIO on the smallest probe, but a
// small internal void near the candidate is a big fraction of the small probe
// (~6% of 8.5mm3) and a negligible fraction of the full-size probe (~1% of
// 44mm3). The full 0.9mm dowel genuinely fits, so fitDowel must return it,
// not bail out in the fast path.
test('fitDowel is not fooled by a small void that only dominates the smallest probe', async () => {
  const slab = Manifold.cube([40, 40, 20], true);
  const voidCube = Manifold.cube([0.8, 0.8, 0.8], true).translate([1.2, 0, 0]);
  const solid = slab.subtract(voidCube);
  slab.delete();
  voidCube.delete();
  const splitter: any = new ManifoldSplitter();

  const fit = splitter.fitDowel(solid, 0.9, placeAlongX, { holeRadius: 0.9, holeDepth: 3 });

  solid.delete();
  assert.ok(fit, 'expected the full-size dowel to fit despite a tiny nearby void');
  assert.equal(fit.radius, 0.9, `expected full radius 0.9, got ${fit && fit.radius}`);
  assert.equal(fit.depth, 3);
});

// --- splitSTL: reports the holes it actually drilled ---------------------------
//
// Holes are silently resized today (down to 0.45x the requested radius), so the
// result must say what was drilled: axis, centre, radius, depth. A solid
// 60x20x20 box split once at x=30 must report at least the centre hole of the
// cut face at full size.
test('splitSTL reports drilled holes with axis, position, radius, depth', async () => {
  const fs = await importModule('node:fs/promises');
  const os = await importModule('node:os');
  const path = await importModule('node:path');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'splitstl-'));

  const splitter: any = new ManifoldSplitter();
  const box = Manifold.cube([60, 20, 20]);
  const stlMesh = splitter.meshToSTL(box.getMesh());
  box.delete();
  const inputPath = path.join(tmp, 'box.stl');
  await splitter.writeSTLFile(stlMesh, inputPath);

  const result = await splitter.splitSTL({
    inputPath,
    outputDir: tmp,
    dimensions: { x: 30, y: 100, z: 100 },
    balancedCutting: true,
    alignmentHoles: { enabled: true, diameter: 1.8, depth: 3, spacing: 'sparse' },
  });

  assert.equal(result.success, true, `split failed: ${result.error}`);
  assert.ok(Array.isArray(result.holes), 'result.holes must be an array when holes are enabled');
  assert.ok(result.holes.length >= 1, `expected at least the centre hole, got ${result.holes?.length}`);
  for (const h of result.holes) {
    assert.equal(h.axis, 'x');
    assert.ok(Math.abs(h.position[0] - 30) < 1e-6, `hole centred on the cut plane, got x=${h.position[0]}`);
    assert.ok(h.radius > 0 && h.radius <= 0.9, `radius in (0, 0.9], got ${h.radius}`);
    assert.ok(h.depth > 0 && h.depth <= 3, `depth in (0, 3], got ${h.depth}`);
  }
  // The centre of a 20x20 solid face has room for the full-size dowel.
  assert.ok(result.holes.some((h: any) => h.radius === 0.9 && h.depth === 3),
    'centre hole should be full-size');
});

// --- splitSTL: holes must not overlap each other --------------------------------
//
// Two X cut planes only 3mm apart (manual split positions; the client allows
// down to 5mm, and 3mm-deep opposing holes need 7.4mm of solid). Each plane's
// centre hole lands at the same (y,z), spanning cut+-3mm in x — so the second
// hole is drilled straight through the first unless dowel probes are validated
// against the LIVE drilled solid rather than the pristine input mesh.
test('holes on nearby parallel cut planes do not overlap', async () => {
  const fs = await importModule('node:fs/promises');
  const os = await importModule('node:os');
  const path = await importModule('node:path');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'splitstl-'));

  const splitter: any = new ManifoldSplitter();
  const box = Manifold.cube([60, 20, 20]);
  const stlMesh = splitter.meshToSTL(box.getMesh());
  box.delete();
  const inputPath = path.join(tmp, 'box.stl');
  await splitter.writeSTLFile(stlMesh, inputPath);

  const result = await splitter.splitSTL({
    inputPath,
    outputDir: tmp,
    dimensions: { x: 100, y: 100, z: 100 },
    balancedCutting: true,
    splitPositions: { x: [27, 30], y: [], z: [] },
    alignmentHoles: { enabled: true, diameter: 1.8, depth: 3, spacing: 'sparse' },
  });

  assert.equal(result.success, true, `split failed: ${result.error}`);
  const holes = result.holes as Array<{ axis: string; position: number[]; radius: number; depth: number }>;
  assert.ok(holes.length >= 1, 'expected at least one hole on the first plane');

  const AXIS = { x: 0, y: 1, z: 2 } as const;
  for (let i = 0; i < holes.length; i++) {
    for (let j = i + 1; j < holes.length; j++) {
      const a = holes[i], b = holes[j];
      if (a.axis !== b.axis) continue; // this test only produces x-axis holes
      const ax = AXIS[a.axis as 'x'];
      const axialGap = Math.abs(a.position[ax] - b.position[ax]) - (a.depth + b.depth);
      const lat = [0, 1, 2].filter(k => k !== ax);
      const lateralDist = Math.hypot(
        a.position[lat[0]] - b.position[lat[0]],
        a.position[lat[1]] - b.position[lat[1]],
      );
      const overlap = axialGap < 0 && lateralDist < a.radius + b.radius;
      assert.ok(
        !overlap,
        `holes ${i} and ${j} overlap: ` +
          `${a.axis}=${a.position[ax]} r=${a.radius} d=${a.depth} vs ` +
          `${b.axis}=${b.position[ax]} r=${b.radius} d=${b.depth}, lateral ${lateralDist.toFixed(2)}mm`
      );
    }
  }
});

// --- grid mode: exact bounds from the slice ------------------------------------

async function splitBoxWithHoles(solid: any, dims: { x: number; y: number; z: number }) {
  const fs = await importModule('node:fs/promises');
  const os = await importModule('node:os');
  const path = await importModule('node:path');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'splitstl-'));
  const splitter: any = new ManifoldSplitter();
  const inputPath = path.join(tmp, 'model.stl');
  await splitter.writeSTLFile(splitter.meshToSTL(solid.getMesh()), inputPath);
  solid.delete();
  return splitter.splitSTL({
    inputPath,
    outputDir: tmp,
    dimensions: dims,
    balancedCutting: true,
    alignmentHoles: { enabled: true, diameter: 1.8, depth: 3, spacing: 'sparse' },
  });
}

function holeAt(holes: any[], y: number, z: number, tol = 0.05) {
  return holes.find(h => Math.abs(h.position[1] - y) < tol && Math.abs(h.position[2] - z) < tol);
}

// Grid mode candidates are inset edgeInset = 2.5 * 0.9 = 2.25mm from the face
// bounds. With EXACT bounds (from the 2D slice) the sparse pattern on a solid
// 20x20 face is fully determined: corners at 2.25/17.75 and the centre at 10.
// The old 3D-probe bounds are quantized to the 2mm sample size, so candidates
// drift 1-2mm and edge holes sit at unpredictable, sometimes unsafe spots.
test('grid mode drills the full sparse pattern at exact positions on a solid box', async () => {
  const result = await splitBoxWithHoles(Manifold.cube([60, 20, 20]), { x: 30, y: 100, z: 100 });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  const holes = result.holes;
  assert.equal(holes.length, 5, `expected 4 corners + centre, got ${holes.length}: ${JSON.stringify(holes.map((h: any) => h.position))}`);
  for (const [y, z] of [[2.25, 2.25], [2.25, 17.75], [17.75, 2.25], [17.75, 17.75], [10, 10]]) {
    const h = holeAt(holes, y, z);
    assert.ok(h, `missing hole at (${y}, ${z}); got ${JSON.stringify(holes.map((h: any) => h.position))}`);
    assert.equal(h.radius, 0.9, `hole at (${y},${z}) should be full-size, got r=${h.radius}`);
    assert.equal(h.depth, 3);
  }
});

// A 4x4 face is smaller than 2*edgeInset (4.5mm) so the corner pattern cannot
// fit — but a single centred full-size dowel can (probe radius 1.4 < 2). The
// face must get that one hole, not zero.
test('grid mode places a single centred hole on a face too small for the pattern', async () => {
  const result = await splitBoxWithHoles(Manifold.cube([60, 4, 4]), { x: 30, y: 100, z: 100 });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  const holes = result.holes;
  assert.equal(holes.length, 1, `expected exactly the centre hole, got ${holes.length}: ${JSON.stringify(holes.map((h: any) => h.position))}`);
  assert.ok(holeAt(holes, 2, 2), `centre hole at (2,2), got ${JSON.stringify(holes[0]?.position)}`);
  assert.equal(holes[0].radius, 0.9);
});

// Hollow square tube (40x40 outer, 6mm walls): the cut face is a ring. The old
// probe-based bounds either miss the walls entirely (empty centre) or collapse
// to one wall. With exact ring bounds the 4 sparse corner candidates all land
// mid-wall and fit full-size; the centre candidate is in the void and must be
// rejected by the embed probe.
test('grid mode drills all four corners of a hollow tube face and skips the void centre', async () => {
  const outer = Manifold.cube([60, 40, 40]);
  const inner = Manifold.cube([62, 28, 28]).translate([-1, 6, 6]);
  const tube = outer.subtract(inner);
  outer.delete();
  inner.delete();
  const result = await splitBoxWithHoles(tube, { x: 30, y: 100, z: 100 });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  const holes = result.holes;
  assert.equal(holes.length, 4, `expected 4 corner holes, got ${holes.length}: ${JSON.stringify(holes.map((h: any) => h.position))}`);
  for (const [y, z] of [[2.25, 2.25], [2.25, 37.75], [37.75, 2.25], [37.75, 37.75]]) {
    const h = holeAt(holes, y, z);
    assert.ok(h, `missing corner hole at (${y}, ${z}); got ${JSON.stringify(holes.map((h: any) => h.position))}`);
    assert.equal(h.radius, 0.9, `corner hole at (${y},${z}) should be full-size, got r=${h.radius}`);
  }
});

// --- splitSTL: stale/invalid manual split positions ----------------------------
//
// Manual split positions persist in the client's localStorage across model
// changes, so offsets tuned for a big model arrive for a small one (75mm on a
// 60mm box), along with negatives and duplicates. The splitter must ignore
// those instead of building a non-monotonic boundary array (negative-size
// cutting boxes, phantom sections).
test('splitSTL ignores out-of-range and duplicate manual split positions', async () => {
  const fs = await importModule('node:fs/promises');
  const os = await importModule('node:os');
  const path = await importModule('node:path');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'splitstl-'));

  const splitter: any = new ManifoldSplitter();
  const box = Manifold.cube([60, 20, 20]);
  await splitter.writeSTLFile(splitter.meshToSTL(box.getMesh()), path.join(tmp, 'box.stl'));
  box.delete();

  const result = await splitter.splitSTL({
    inputPath: path.join(tmp, 'box.stl'),
    outputDir: tmp,
    dimensions: { x: 100, y: 100, z: 100 },
    balancedCutting: true,
    splitPositions: { x: [30, 75, -5, 30], y: [], z: [] },
    alignmentHoles: { enabled: true, diameter: 1.8, depth: 3, spacing: 'sparse' },
  });

  assert.equal(result.success, true, `split failed: ${result.error}`);
  assert.equal(result.sections.x, 2, `only the in-range cut at 30 should count, got sections.x=${result.sections.x}`);
  assert.equal(result.parts.length, 2, `expected 2 parts, got ${result.parts.length}`);
  for (const h of result.holes) {
    assert.ok(Math.abs(h.position[0] - 30) < 1e-6, `holes only at the valid cut plane, got x=${h.position[0]}`);
  }
});

// --- runner -------------------------------------------------------------------
async function main() {
  const mod = await importModule('manifold-3d');
  const wasm = await mod.default();
  wasm.setup();
  Manifold = wasm.Manifold;

  for (const t of tests) {
    try {
      await t.fn();
      passed++;
      console.log('ok  -', t.name);
    } catch (e) {
      failed++;
      console.error('FAIL -', t.name);
      console.error(e);
    }
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

main();
