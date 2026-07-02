const wd = setTimeout(() => { console.error('WATCHDOG'); process.exit(124); }, 200000);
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

  const holeRadius = 0.9, holeDepth = 3, dowelMargin = 0.7, embedThreshold = 0.96;
  // Empty section: X-cut at 28.3, Y-cell[-165,15], Z-cell[10.8,100.8]
  const cut = 28.3;
  const cell = { min1: -165, max1: 15, min2: 10.8, max2: 100.8 };
  const res = splitter.contourHolePositions(m, Manifold, CrossSection, cut, 'x', cell, 'normal', holeRadius);
  console.log(`generated=${res.points.length} radius=${res.radius}`);
  const r = res.radius;

  // Keep lateralMargin=0.5 (no break-out) but shrink the DOWEL radius. Report
  // best embed (over depth) for each radius; a radius "fits" if embed >= 0.96.
  const lateralMargin = 0.5;
  const radii = [0.9, 0.7, 0.5, 0.4, 0.3];
  const depths = [holeDepth, holeDepth * 2 / 3, holeDepth / 3];
  for (const p of res.points) {
    const gy = p.c1, gz = p.c2;
    const row: string[] = [];
    let fitR = 0;
    for (const dr of radii) {
      let best = 0;
      for (const d of depths) {
        const pl = 2 * (d + dowelMargin);
        const pr = dr + lateralMargin;
        const probe = Manifold.cylinder(pl, pr, pr, 24).translate([0, 0, -pl / 2]).rotate([0, 90, 0]).translate([cut, gy, gz]);
        const emb = probe.intersect(m).volume() / probe.volume();
        probe.delete();
        best = Math.max(best, emb);
      }
      row.push(`r${dr}:${(best * 100).toFixed(0)}%`);
      if (best >= embedThreshold && fitR === 0) fitR = dr;
    }
    console.log(`  pt y=${gy.toFixed(1)} z=${gz.toFixed(1)}  ${row.join(' ')}  -> fits@r=${fitR || 'none'}`);
  }
  console.log(`(lateralMargin=${lateralMargin}, threshold=${embedThreshold}; biggest radius reaching threshold = the dowel we'd place)`);
}
main().then(() => { clearTimeout(wd); process.exit(0); }).catch(e => { console.error('ERR', e); process.exit(1); });
