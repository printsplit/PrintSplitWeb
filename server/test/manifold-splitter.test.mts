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

/** Cylinder along +X, centred on the origin — same shape the drilling loop's `place` builds for X cuts. */
function placeAlongX(r: number, len: number) {
  return Manifold.cylinder(len, r, r, 16)
    .translate([0, 0, -len / 2])
    .rotate([0, 90, 0]);
}

// --- fitDowel: full requested diameter or nothing ------------------------------
//
// A 1.68mm plate cannot hold the requested 1.8mm dowel (its clearance probe
// needs ~2.8mm of solid). The dowel is NEVER narrowed below the requested
// diameter — a hole the pin can't enter is worse than no hole — so the answer
// here must be null, not a shrunken hole.
test('fitDowel refuses to narrow the dowel below the requested diameter', async () => {
  const plate = Manifold.cube([40, 40, 1.68], true);
  const splitter: any = new ManifoldSplitter();

  const fit = splitter.fitDowel(plate, placeAlongX, { holeRadius: 0.9, holeDepth: 3 });

  plate.delete();
  assert.equal(fit, null, `expected no hole in a 1.68mm plate, got ${JSON.stringify(fit)}`);
});

// A 10mm plate holds the full dowel at full depth.
test('fitDowel drills the requested size where the wall allows it', async () => {
  const plate = Manifold.cube([40, 40, 10], true);
  const splitter: any = new ManifoldSplitter();

  const fit = splitter.fitDowel(plate, placeAlongX, { holeRadius: 0.9, holeDepth: 3 });

  plate.delete();
  assert.ok(fit, 'expected the dowel to fit in a 10mm plate');
  assert.equal(fit.radius, 0.9);
  assert.equal(fit.depth, 3);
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

  const fit = splitter.fitDowel(solid, placeAlongX, { holeRadius: 0.9, holeDepth: 3 });

  solid.delete();
  assert.ok(fit, 'expected the full-size dowel to fit despite a tiny nearby void');
  assert.equal(fit.radius, 0.9, `expected full radius 0.9, got ${fit && fit.radius}`);
  assert.equal(fit.depth, 3);
});

// --- splitSTL: reports the holes it actually drilled ---------------------------
//
// The result must say what was drilled: axis, centre, radius, depth. Radius is
// always exactly the requested one (holes are never narrowed); depth may drop
// to 2/3 or 1/3 on thin parts. A solid 60x20x20 box split once at x=30 must
// report at least the centre hole of the cut face at full size.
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
    assert.equal(h.radius, 0.9, `radius is exactly the requested 0.9, got ${h.radius}`);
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

async function splitBoxWithHoles(
  solid: any,
  dims: { x: number; y: number; z: number },
  opts: { holes?: Record<string, unknown>; balancedCutting?: boolean } = {},
) {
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
    balancedCutting: opts.balancedCutting ?? true,
    alignmentHoles: { enabled: true, diameter: 1.8, depth: 3, spacing: 'sparse', ...opts.holes },
  });
}

// Lateral clearance the splitter keeps between holes / from cut planes
// (ManifoldSplitter.LATERAL_MARGIN).
const LATERAL_MARGIN = 0.5;

/**
 * Pairs of drilled holes that overlap or sit closer than the lateral margin:
 * their axial spans intersect and their centres are laterally closer than
 * ra + rb + LATERAL_MARGIN. Holes on different axes are skipped (they cross
 * at right angles and are guarded by the live-solid probe).
 */
function tooClosePairs(holes: Array<{ axis: string; position: number[]; radius: number; depth: number }>) {
  const AX = { x: 0, y: 1, z: 2 } as Record<string, number>;
  const bad: string[] = [];
  for (let i = 0; i < holes.length; i++) {
    for (let j = i + 1; j < holes.length; j++) {
      const a = holes[i], b = holes[j];
      if (a.axis !== b.axis) continue;
      const ax = AX[a.axis];
      if (Math.abs(a.position[ax] - b.position[ax]) >= a.depth + b.depth) continue;
      const lat = [0, 1, 2].filter(k => k !== ax);
      const d = Math.hypot(a.position[lat[0]] - b.position[lat[0]], a.position[lat[1]] - b.position[lat[1]]);
      if (d < a.radius + b.radius + LATERAL_MARGIN - 1e-6) {
        bad.push(`#${i}(${a.position.map(v => v.toFixed(2))}) ~ #${j}(${b.position.map(v => v.toFixed(2))}) d=${d.toFixed(2)}`);
      }
    }
  }
  return bad;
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

// --- grid mode: Y and Z axis mappings -------------------------------------------
//
// The X/Y/Z drilling paths differ only by an axis mapping; these two tests pin
// the Y and Z mappings (cut position on the right coordinate, pattern in the
// right perpendicular plane) so the mapping is guarded by behavior, not by the
// code being copy-pasted per axis.
test('grid mode drills the sparse pattern on a Y cut', async () => {
  const result = await splitBoxWithHoles(Manifold.cube([20, 60, 20]), { x: 100, y: 30, z: 100 });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  const holes = result.holes;
  assert.equal(holes.length, 5, `expected 5 holes, got ${holes.length}: ${JSON.stringify(holes.map((h: any) => h.position))}`);
  for (const h of holes) {
    assert.equal(h.axis, 'y');
    assert.ok(Math.abs(h.position[1] - 30) < 1e-6, `hole on the y=30 plane, got y=${h.position[1]}`);
    assert.equal(h.radius, 0.9);
  }
  for (const [x, z] of [[2.25, 2.25], [2.25, 17.75], [17.75, 2.25], [17.75, 17.75], [10, 10]]) {
    assert.ok(
      holes.find((h: any) => Math.abs(h.position[0] - x) < 0.05 && Math.abs(h.position[2] - z) < 0.05),
      `missing hole at (x=${x}, z=${z}); got ${JSON.stringify(holes.map((h: any) => h.position))}`
    );
  }
});

test('grid mode drills the sparse pattern on a Z cut', async () => {
  const result = await splitBoxWithHoles(Manifold.cube([20, 20, 60]), { x: 100, y: 100, z: 30 });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  const holes = result.holes;
  assert.equal(holes.length, 5, `expected 5 holes, got ${holes.length}: ${JSON.stringify(holes.map((h: any) => h.position))}`);
  for (const h of holes) {
    assert.equal(h.axis, 'z');
    assert.ok(Math.abs(h.position[2] - 30) < 1e-6, `hole on the z=30 plane, got z=${h.position[2]}`);
    assert.equal(h.radius, 0.9);
  }
  for (const [x, y] of [[2.25, 2.25], [2.25, 17.75], [17.75, 2.25], [17.75, 17.75], [10, 10]]) {
    assert.ok(
      holes.find((h: any) => Math.abs(h.position[0] - x) < 0.05 && Math.abs(h.position[1] - y) < 0.05),
      `missing hole at (x=${x}, y=${y}); got ${JSON.stringify(holes.map((h: any) => h.position))}`
    );
  }
});

// --- adaptive mode: mixed thin/thick faces ---------------------------------------
//
// A cut face that is mostly a 1.7mm plate with one 10x10mm block. Two defects
// this pins down:
//  1. contourHolePositions used to return ONE face-wide radius; the thin plate
//     dragged it to 0.63mm, capping even the thick block's holes below the
//     requested 0.9mm ("holes are almost half the size").
//  2. Candidates were placed on contours eroded by less than the probe's
//     lateral margin, so boundary samples could never pass validation — this
//     face drilled ZERO holes despite the block having room for full size.
// Holes are now always the full requested size (the 1.7mm plate is too thin
// for a 1.8mm dowel and gets none), and probe-consistent erosion must give the
// block a full-size hole.
test('adaptive mode drills a full-size hole in the thick region of a mixed face', async () => {
  const fs = await importModule('node:fs/promises');
  const os = await importModule('node:os');
  const path = await importModule('node:path');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'splitstl-'));

  const splitter: any = new ManifoldSplitter();
  const block = Manifold.cube([60, 10, 10]);
  const plate = Manifold.cube([60, 60, 1.7]).translate([0, 10, 0]);
  const solid = block.add(plate);
  block.delete();
  plate.delete();
  await splitter.writeSTLFile(splitter.meshToSTL(solid.getMesh()), path.join(tmp, 'mixed.stl'));
  solid.delete();

  const result = await splitter.splitSTL({
    inputPath: path.join(tmp, 'mixed.stl'),
    outputDir: tmp,
    dimensions: { x: 30, y: 100, z: 100 },
    balancedCutting: true,
    alignmentHoles: { enabled: true, diameter: 1.8, depth: 3, spacing: 'normal', adaptivePlacement: true },
  });

  assert.equal(result.success, true, `split failed: ${result.error}`);
  const holes = result.holes as Array<{ position: number[]; radius: number }>;
  const blockHoles = holes.filter(h => h.position[1] < 10);
  assert.ok(blockHoles.length >= 1,
    `expected at least one hole in the 10x10 block, got holes at ${JSON.stringify(holes.map(h => h.position))}`);
  assert.ok(blockHoles.some(h => h.radius === 0.9),
    `block has room for the full 0.9mm radius; got radii ${JSON.stringify(blockHoles.map(h => h.radius))}`);
  // Holes are never narrower than requested — thin regions get none instead.
  assert.ok(holes.every(h => h.radius === 0.9),
    `all drilled holes must be full-size; got radii ${JSON.stringify(holes.map(h => h.radius))}`);
});

// --- same-plane holes must never overlap ----------------------------------------
//
// Dowels accepted on one cut plane are batched and subtracted at the end of the
// plane, so the live-solid probe cannot see them; the grid pattern alone does
// not keep candidates apart (corners are inset 2.5r from the material bounds,
// so a ~5r face packs all corners + centre together, and dense 1/3 points land
// within 2r of corners/midpoints on ~10-13.5r faces). The splitter must keep
// every pair of same-plane holes at least 2r + LATERAL_MARGIN apart.
const faceCases: Array<{ name: string; size: number; spacing: string; expected: number; at?: number[][] }> = [
  // Too small for a spread corner pattern: one centred hole, not a cluster.
  { name: 'sparse on a 5x5 face', size: 5, spacing: 'sparse', expected: 1, at: [[2.5, 2.5]] },
  { name: 'sparse on a 6x6 face', size: 6, spacing: 'sparse', expected: 1, at: [[3, 3]] },
  // Corners + centre + midpoints survive; the 1/3 points crowd them and go.
  { name: 'dense on a 10x10 face', size: 10, spacing: 'dense', expected: 9 },
  { name: 'dense on a 12x12 face', size: 12, spacing: 'dense', expected: 9 },
];
for (const fc of faceCases) {
  test(`grid mode: no overlapping holes, ${fc.name}`, async () => {
    const result = await splitBoxWithHoles(Manifold.cube([60, fc.size, fc.size]), { x: 30, y: 100, z: 100 },
      { holes: { spacing: fc.spacing } });
    assert.equal(result.success, true, `split failed: ${result.error}`);
    const holes = result.holes;
    const bad = tooClosePairs(holes);
    assert.deepEqual(bad, [], `holes too close: ${bad.join('; ')}`);
    assert.equal(holes.length, fc.expected,
      `expected ${fc.expected} holes, got ${holes.length}: ${JSON.stringify(holes.map((h: any) => h.position))}`);
    for (const [y, z] of fc.at ?? []) {
      assert.ok(holeAt(holes, y, z), `expected a hole at (${y}, ${z}); got ${JSON.stringify(holes.map((h: any) => h.position))}`);
    }
  });
}

// Well-sized faces keep their full pattern.
test('grid mode keeps the full normal (9) and dense (13) patterns on roomy faces', async () => {
  const normal = await splitBoxWithHoles(Manifold.cube([60, 20, 20]), { x: 30, y: 100, z: 100 }, { holes: { spacing: 'normal' } });
  assert.equal(normal.holes.length, 9, `normal 20x20: expected 9 holes, got ${normal.holes.length}`);
  assert.deepEqual(tooClosePairs(normal.holes), []);
  const dense = await splitBoxWithHoles(Manifold.cube([60, 30, 30]), { x: 30, y: 100, z: 100 }, { holes: { spacing: 'dense' } });
  assert.equal(dense.holes.length, 13, `dense 30x30: expected 13 holes, got ${dense.holes.length}`);
  assert.deepEqual(tooClosePairs(dense.holes), []);
});

// Adaptive mode Poisson-fills at a fixed spacing (dense: 7mm) regardless of the
// diameter, so an 8mm dowel's candidates are closer than the dowel is wide.
test('adaptive mode: oversized dowels on one face do not overlap', async () => {
  const result = await splitBoxWithHoles(Manifold.cube([60, 30, 30]), { x: 30, y: 100, z: 100 },
    { holes: { spacing: 'dense', diameter: 8, adaptivePlacement: true } });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  assert.ok(result.holes.length >= 1, 'expected at least one 8mm hole on a 30x30 face');
  const bad = tooClosePairs(result.holes);
  assert.deepEqual(bad, [], `holes too close: ${bad.join('; ')}`);
  assert.ok(result.holes.every((h: any) => h.radius === 4), 'every hole at the requested 4mm radius');
});

// --- holes must stay clear of PERPENDICULAR cut planes ----------------------------
//
// Balanced cutting off, a 102.5mm-long box with 100mm max size: the last Y cell
// holds a 2.5mm strip of the X cut face. Grid mode's small-face fallback put a
// 1.8mm hole at its centre, 1.25mm from the y=100 cut plane — the embed probe
// tests the UNCUT solid, which continues across that plane, so it passed, and
// the part split at y=100 was left with a 0.35mm skin over the hole. No hole may
// sit closer than radius + LATERAL_MARGIN to a perpendicular cut plane (the
// model's outer boundary is the probe's job and is not checked here).
test('no hole sits within radius + margin of a perpendicular cut plane', async () => {
  for (const adaptivePlacement of [false, true]) {
    const result = await splitBoxWithHoles(Manifold.cube([60, 102.5, 20]), { x: 30, y: 100, z: 1000 },
      { balancedCutting: false, holes: { spacing: 'normal', adaptivePlacement } });
    assert.equal(result.success, true, `split failed: ${result.error}`);
    const near = result.holes.filter((h: any) =>
      h.axis !== 'y' && Math.abs(h.position[1] - 100) < h.radius + LATERAL_MARGIN - 1e-6);
    assert.deepEqual(near.map((h: any) => h.position), [],
      `${adaptivePlacement ? 'adaptive' : 'grid'}: holes too close to the y=100 cut plane`);
    // The roomy cells still get their holes.
    assert.ok(result.holes.filter((h: any) => h.axis === 'x').length >= 9,
      `${adaptivePlacement ? 'adaptive' : 'grid'}: expected the main X face to keep its holes`);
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

// --- uniform cuts: don't shave slivers off separate features --------------------
//
// A cut that lands a few mm inside a feature that is otherwise wholly on the far
// side (e.g. one foot of a figurine) leaves a thin slab as its own disconnected
// part. Here a 185mm bridge joins a left block (ending at x=88.6) and a right
// block (starting at x=110) whose toe sticks out to x=97 below the bridge, not
// touching it. With a 100mm limit the nominal cut is at x=100, 3mm into the
// toe, whose x<100 end is then a separate 3mm slab. Balanced cutting must slide
// the cut back into the 88.6..97 gap (each piece still <= 100mm) so the split
// yields exactly two parts.
function barOnTwoFeet() {
  const bridge = Manifold.cube([185, 40, 20]).translate([0, 0, 40]);
  const left = Manifold.cube([88.6, 40, 40]);
  const right = Manifold.cube([75, 40, 40]).translate([110, 0, 0]);
  const toe = Manifold.cube([13, 40, 20]).translate([97, 0, 0]);
  const solid = Manifold.union([bridge, left, right, toe]);
  bridge.delete(); left.delete(); right.delete(); toe.delete();
  return solid;
}

test('balanced cutting moves a cut that would shave a sliver off a separate feature', async () => {
  const result = await splitBoxWithHoles(barOnTwoFeet(), { x: 100, y: 100, z: 100 }, { holes: { enabled: false } });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  assert.equal(result.parts.length, 2,
    `expected 2 parts (no sliver), got ${result.parts.map((p: any) => p.name).join(', ')}`);
  const cut = result.cutPositions.x[0];
  assert.ok(cut > 88.6 && cut < 97, `X cut should sit in the gap between the feet, got ${cut}`);
  assert.ok(cut >= 85 - 1e-6, `second piece must still fit 100mm, cut=${cut}`);
});

test('a cut that makes no sliver is left exactly where it was', async () => {
  const result = await splitBoxWithHoles(Manifold.cube([185, 40, 40]), { x: 100, y: 100, z: 100 }, { holes: { enabled: false } });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  assert.deepEqual(result.cutPositions.x, [100]);
  assert.equal(result.parts.length, 2);
});

test('regular (non-balanced) cutting keeps cuts at the exact max dimension', async () => {
  const result = await splitBoxWithHoles(barOnTwoFeet(), { x: 100, y: 100, z: 100 },
    { holes: { enabled: false }, balancedCutting: false });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  assert.deepEqual(result.cutPositions.x, [100]);
  assert.equal(result.parts.length, 3, 'the literal cut at 100 does leave the toe slab');
});

// Real-model regression: Makey at 100x100x200 used to produce two 3mm-thick
// foot slabs (6 parts). The STL is gitignored, so this runs only where the
// file is present.
test('Makey.stl at 100x100x200 splits into 4 parts with no slivers', async () => {
  const fs = await importModule('node:fs/promises');
  const os = await importModule('node:os');
  const path = await importModule('node:path');
  const input = path.resolve(process.cwd(), '..', 'Makey.stl');
  try { await fs.access(input); } catch { console.log('     (skipped: Makey.stl not present)'); return; }
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'splitstl-'));
  const splitter: any = new ManifoldSplitter();
  const result = await splitter.splitSTL({
    inputPath: input, outputDir: tmp, dimensions: { x: 100, y: 100, z: 200 }, balancedCutting: true,
    alignmentHoles: { enabled: false, diameter: 1.8, depth: 3, spacing: 'normal', adaptivePlacement: false },
  });
  assert.equal(result.success, true, `split failed: ${result.error}`);
  assert.equal(result.parts.length, 4,
    `expected 4 parts, got ${result.parts.map((p: any) => p.name).join(', ')}`);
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
