import { ManifoldSplitter } from '../src/processing/manifold-splitter.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const wd = setTimeout(() => { console.error('WATCHDOG'); process.exit(124); }, 280000);
wd.unref();

async function main() {
  const splitter = new ManifoldSplitter();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcut-'));
  const stl = process.env.STL || '/home/silver/PrintSplitWeb/oddish-body.STL';
  const dx = Number(process.env.DX || 100), dy = Number(process.env.DY || 100), dz = Number(process.env.DZ || 50);
  await splitter.splitSTL({
    inputPath: stl, outputDir: outDir,
    dimensions: { x: dx, y: dy, z: dz },
    balancedCutting: true,
    alignmentHoles: { enabled: true, diameter: 1.8, depth: 3, spacing: (process.env.SPACING as any) || 'normal', adaptivePlacement: true },
    onProgress: () => {},
  } as any);
}
main().then(() => { clearTimeout(wd); process.exit(0); }).catch((e) => { console.error('ERR', e); process.exit(1); });
