const wd = setTimeout(() => { console.error('WATCHDOG'); process.exit(124); }, 280000);
wd.unref();
const importModule = new Function('s', 'return import(s)');
import { ManifoldSplitter } from '../src/processing/manifold-splitter.js';

async function main() {
  const mod = await importModule('manifold-3d');
  const wasm = await mod.default();
  wasm.setup();
  const { Manifold, Mesh, CrossSection } = wasm;
  const splitter: any = new ManifoldSplitter();
  const mesh = await splitter.parseSTLFile('/home/silver/PrintSplitWeb/helmet.stl');
  const m = new Manifold(new Mesh({ vertProperties: mesh.vertices, triVerts: mesh.triangles, numProp: 3 }));

  const holeRadius = 0.9, holeDepth = 3, dowelMargin = 0.7, embedThreshold = 0.96, lateralMargin = 0.5;

  // 2x2 X/Y grid over the helmet bbox.
  const xs = [[-131.7, 0], [0, 131.2]];
  const ys = [[-165, -13], [-13, 138.8]];
  const zCuts = Number(process.env.ZCUTS ? 0 : 0) || 0;
  const cuts = (process.env.ZLIST || '6,35,60,100').split(',').map(Number);

  for (const cut of cuts) {
    console.log(`\n=== Z cut = ${cut} ===`);
    for (const [xMin, xMax] of xs) for (const [yMin, yMax] of ys) {
      const cell = { min1: xMin, max1: xMax, min2: yMin, max2: yMax };
      const res = splitter.contourHolePositions(m, Manifold, CrossSection, cut, 'z', cell, 'normal', holeRadius);
      const sectionRadius = res.radius;
      let kept = 0;
      for (const p of res.points) {
        const gridX = p.c1, gridY = p.c2;
        let ok = false;
        for (const d of [holeDepth, holeDepth * (2 / 3), holeDepth / 3]) {
          const probeLen = 2 * (d + dowelMargin);
          const pr = sectionRadius + lateralMargin;
          const probe = Manifold.cylinder(probeLen, pr, pr, 16).translate([gridX, gridY, cut - probeLen / 2]);
          const emb = probe.intersect(m).volume() / probe.volume();
          probe.delete();
          if (emb >= embedThreshold) { ok = true; break; }
        }
        if (ok) kept++;
      }
      console.log(`  cell x[${xMin.toFixed(0)},${xMax.toFixed(0)}] y[${yMin.toFixed(0)},${yMax.toFixed(0)}]: generated=${res.points.length} kept=${kept} r=${sectionRadius.toFixed(2)}`);
    }
  }
}
main().then(() => { clearTimeout(wd); process.exit(0); }).catch(e => { console.error('ERR', e); process.exit(1); });
