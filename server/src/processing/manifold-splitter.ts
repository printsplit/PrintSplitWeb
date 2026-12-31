import * as fs from 'fs/promises';
import * as path from 'path';
import { ProcessingOptions, ProcessingResult } from './processing-service';
import { coverRegion, makeRng } from './geometry/polygon-utils';

// Minimum volume (mm³) for a cut component to be emitted as its own part.
// Anything smaller is a floating cut artifact, not a printable chunk.
const MIN_PART_VOLUME = 1.0;

// Dynamic import types
type ManifoldToplevel = {
  Manifold: any;
  Mesh: any;
  CrossSection: any;
  setup: () => void;
};

// A cut plane's cross-section (from sliceCrossSection): the 2D section in its
// native frame plus the mappings between native and face (c1,c2) coordinates.
// Computed once per cut plane and shared by every grid cell on it.
type SlicedPlane = {
  section: any;
  toFace: (n: [number, number]) => [number, number];
  toNative: (c1: number, c2: number) => [number, number];
};

export interface STLMesh {
  vertices: Float32Array;
  triangles: Uint32Array;
  bounds: {
    min: [number, number, number];
    max: [number, number, number];
  };
}

export interface RepairResult {
  success: boolean;
  wasRepaired: boolean;
  outputPath?: string;
  report: {
    originalStatus: string;
    repairedStatus: string;
    originalVertices: number;
    repairedVertices: number;
    originalTriangles: number;
    repairedTriangles: number;
  };
  error?: string;
}

export class ManifoldSplitter {
  private manifold: ManifoldToplevel | null = null;
  private jobId?: string;
  private onProgress?: (percent: number, message: string) => void | Promise<void>;
  private shouldCancel?: () => boolean | Promise<boolean>;

  /**
   * Throw if the job has been cancelled. Called at coarse loop boundaries so
   * a cancellation request takes effect during the long split rather than
   * only at the start/end of processing.
   */
  private async checkCancelled() {
    if (this.shouldCancel && (await this.shouldCancel())) {
      throw new Error('Job was cancelled');
    }
  }

  /**
   * Set job ID for logging purposes
   */
  setJobId(jobId: string) {
    this.jobId = jobId;
  }

  /**
   * Job-specific logging with [Job ID] prefix
   */
  private log(message: string, ...args: any[]) {
    const prefix = this.jobId ? `[Job ${this.jobId}]` : '[ManifoldSplitter]';
    console.log(prefix, message, ...args);
  }

  /**
   * Report progress to worker
   */
  private async reportProgress(percent: number, message: string) {
    this.log(`${percent.toFixed(1)}% - ${message}`);
    if (this.onProgress) {
      await this.onProgress(percent, message);
    }
  }

  private async initManifold(): Promise<ManifoldToplevel> {
    if (!this.manifold) {
      // Dynamic import for ES Module compatibility - use Function constructor to avoid TS compilation
      const importManifold = new Function('specifier', 'return import(specifier)');
      const manifoldModule = await importManifold('manifold-3d');
      const ManifoldModule = manifoldModule.default;
      const manifoldInstance = await ManifoldModule();
      manifoldInstance.setup();
      this.manifold = manifoldInstance;
    }
    return this.manifold!;
  }
  /**
   * Parse STL file and return mesh data
   */
  async parseSTLFile(filePath: string): Promise<STLMesh> {
    console.log('Parsing STL file:', filePath);

    const buffer = await fs.readFile(filePath);
    const dataView = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);

    // Detect format. An ASCII STL begins with the token "solid"; a binary STL
    // has an 80-byte header + 4-byte triangle count + 50 bytes per triangle.
    // Relying on the size formula alone is unreliable: a binary file with
    // trailing bytes gets mis-parsed as ASCII (yielding an empty mesh), and an
    // ASCII file can coincidentally satisfy the formula. Combine both signals.
    const triangleCount = dataView.getUint32(80, true);
    const expectedSize = 80 + 4 + (triangleCount * 50);
    const startsWithSolid =
      buffer.length >= 5 && buffer.slice(0, 5).toString('ascii').toLowerCase() === 'solid';

    // Treat as binary when the size matches the formula, or when it doesn't
    // start with "solid" (binary headers may coincidentally start with it, so
    // the size match takes precedence).
    if (buffer.length === expectedSize || !startsWithSolid) {
      return this.parseBinarySTL(dataView);
    } else {
      return this.parseASCIISTL(buffer.toString('utf8'));
    }
  }

  private parseBinarySTL(dataView: DataView): STLMesh {
    const triangleCount = dataView.getUint32(80, true);
    console.log('Binary STL with', triangleCount, 'triangles');

    const vertices: number[] = [];
    const triangles: number[] = [];
    const vertexMap = new Map<string, number>();
    let vertexIndex = 0;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    for (let i = 0; i < triangleCount; i++) {
      const offset = 84 + i * 50;

      // Skip normal vector (3 floats)
      // Read 3 vertices (9 floats total)
      for (let v = 0; v < 3; v++) {
        const vertexOffset = offset + 12 + v * 12;
        const x = dataView.getFloat32(vertexOffset, true);
        const y = dataView.getFloat32(vertexOffset + 4, true);
        const z = dataView.getFloat32(vertexOffset + 8, true);

        // Update bounds
        minX = Math.min(minX, x); maxX = Math.max(maxX, x);
        minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);

        // Create unique key for vertex deduplication
        const key = `${x.toFixed(6)},${y.toFixed(6)},${z.toFixed(6)}`;

        let index = vertexMap.get(key);
        if (index === undefined) {
          index = vertexIndex++;
          vertexMap.set(key, index);
          vertices.push(x, y, z);
        }

        triangles.push(index);
      }
    }

    console.log('Parsed', vertices.length / 3, 'unique vertices,', triangles.length / 3, 'triangles');

    return {
      vertices: new Float32Array(vertices),
      triangles: new Uint32Array(triangles),
      bounds: {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ]
      }
    };
  }

  private parseASCIISTL(content: string): STLMesh {
    console.log('Parsing ASCII STL');

    const vertices: number[] = [];
    const triangles: number[] = [];
    const vertexMap = new Map<string, number>();
    let vertexIndex = 0;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    const lines = content.split('\n');
    let triangleVertices: number[] = [];

    for (const line of lines) {
      const trimmed = line.trim().toLowerCase();

      if (trimmed.startsWith('vertex')) {
        const coords = trimmed.split(/\s+/).slice(1).map(Number);
        if (coords.length === 3) {
          const [x, y, z] = coords;

          // Update bounds
          minX = Math.min(minX, x); maxX = Math.max(maxX, x);
          minY = Math.min(minY, y); maxY = Math.max(maxY, y);
          minZ = Math.min(minZ, z); maxZ = Math.max(maxZ, z);

          const key = `${x.toFixed(6)},${y.toFixed(6)},${z.toFixed(6)}`;
          let index = vertexMap.get(key);
          if (index === undefined) {
            index = vertexIndex++;
            vertexMap.set(key, index);
            vertices.push(x, y, z);
          }

          triangleVertices.push(index);
        }
      } else if (trimmed === 'endfacet') {
        if (triangleVertices.length === 3) {
          triangles.push(...triangleVertices);
        }
        triangleVertices = [];
      }
    }

    console.log('Parsed', vertices.length / 3, 'unique vertices,', triangles.length / 3, 'triangles');

    return {
      vertices: new Float32Array(vertices),
      triangles: new Uint32Array(triangles),
      bounds: {
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ]
      }
    };
  }

  /**
   * Write mesh data to STL file
   */
  async writeSTLFile(mesh: STLMesh, filePath: string): Promise<void> {
    const triangleCount = mesh.triangles.length / 3;
    const bufferSize = 80 + 4 + (triangleCount * 50);
    const buffer = Buffer.alloc(bufferSize);

    // Write header (80 bytes)
    buffer.write('Manifold STL Export', 0, 'ascii');

    // Write triangle count
    buffer.writeUInt32LE(triangleCount, 80);

    let offset = 84;
    for (let i = 0; i < triangleCount; i++) {
      const i0 = mesh.triangles[i * 3] * 3;
      const i1 = mesh.triangles[i * 3 + 1] * 3;
      const i2 = mesh.triangles[i * 3 + 2] * 3;

      const v0 = [mesh.vertices[i0], mesh.vertices[i0 + 1], mesh.vertices[i0 + 2]];
      const v1 = [mesh.vertices[i1], mesh.vertices[i1 + 1], mesh.vertices[i1 + 2]];
      const v2 = [mesh.vertices[i2], mesh.vertices[i2 + 1], mesh.vertices[i2 + 2]];

      // Calculate normal
      const u = [v1[0] - v0[0], v1[1] - v0[1], v1[2] - v0[2]];
      const v = [v2[0] - v0[0], v2[1] - v0[1], v2[2] - v0[2]];
      const normal = [
        u[1] * v[2] - u[2] * v[1],
        u[2] * v[0] - u[0] * v[2],
        u[0] * v[1] - u[1] * v[0]
      ];
      const len = Math.sqrt(normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]);
      if (len > 0) {
        normal[0] /= len; normal[1] /= len; normal[2] /= len;
      }

      // Write normal
      buffer.writeFloatLE(normal[0], offset);
      buffer.writeFloatLE(normal[1], offset + 4);
      buffer.writeFloatLE(normal[2], offset + 8);

      // Write vertices
      buffer.writeFloatLE(v0[0], offset + 12);
      buffer.writeFloatLE(v0[1], offset + 16);
      buffer.writeFloatLE(v0[2], offset + 20);
      buffer.writeFloatLE(v1[0], offset + 24);
      buffer.writeFloatLE(v1[1], offset + 28);
      buffer.writeFloatLE(v1[2], offset + 32);
      buffer.writeFloatLE(v2[0], offset + 36);
      buffer.writeFloatLE(v2[1], offset + 40);
      buffer.writeFloatLE(v2[2], offset + 44);

      // Skip attribute byte count (2 bytes)
      offset += 50;
    }

    await fs.writeFile(filePath, buffer);
    console.log('Wrote STL file:', filePath);
  }

  /**
   * FAST placement: anchor dowel-hole candidates to the cross-section's
   * bounding box (corners + center, plus edge midpoints and 1/3 points for
   * denser modes). Cheap, but candidates that fall outside a non-rectangular
   * cross-section get rejected downstream, so irregular faces lose most holes.
   * Returns positions in the cut plane's two perpendicular axes (c1, c2).
   *
   * Candidates are NOT guaranteed to be apart from each other — the caller
   * rejects any candidate closer than `minSep` to an already-accepted hole,
   * first-accepted wins. So the order here is a priority: the well-spread
   * corners first, then the centre, then midpoints, then 1/3 points. When the
   * inset corners on an axis would sit closer than `minSep` (narrow face),
   * that axis collapses to its centre line, so a ~5x5 face yields one centred
   * hole instead of an arbitrary member of a corner cluster, and a long thin
   * face keeps its two ends plus the centre.
   */
  private gridHolePositions(
    bounds: { min1: number; max1: number; min2: number; max2: number },
    spacing: 'sparse' | 'normal' | 'dense',
    edgeInset: number,
    minSep: number,
  ): Array<{ c1: number; c2: number; label: string }> {
    const positions: Array<{ c1: number; c2: number; label: string }> = [];
    const width = bounds.max1 - bounds.min1;
    const height = bounds.max2 - bounds.min2;

    const c1 = (bounds.min1 + bounds.max1) / 2;
    const c2 = (bounds.min2 + bounds.max2) / 2;

    // Too small for the inset pattern — fall back to one centred candidate and
    // let the embed probe decide whether any dowel fits there. Returning zero
    // candidates here meant narrow faces (legs, handles) got no alignment at
    // all even when a centred hole fit fine.
    if (width < edgeInset * 2 || height < edgeInset * 2) {
      if (width > 0 && height > 0) {
        positions.push({ c1, c2, label: 'center' });
      }
      return positions;
    }

    // Always: 4 corners + center (sparse minimum). An axis whose inset corners
    // would crowd each other collapses to its centre line (see doc comment).
    const spread1 = width - 2 * edgeInset >= minSep;
    const spread2 = height - 2 * edgeInset >= minSep;
    const lo1 = spread1 ? bounds.min1 + edgeInset : c1, hi1 = spread1 ? bounds.max1 - edgeInset : c1;
    const lo2 = spread2 ? bounds.min2 + edgeInset : c2, hi2 = spread2 ? bounds.max2 - edgeInset : c2;
    const corners = [
      { c1: lo1, c2: lo2, label: 'corner-BL' },
      { c1: lo1, c2: hi2, label: 'corner-TL' },
      { c1: hi1, c2: lo2, label: 'corner-BR' },
      { c1: hi1, c2: hi2, label: 'corner-TR' },
    ];
    for (const p of corners) {
      if (!positions.some(q => q.c1 === p.c1 && q.c2 === p.c2) && !(p.c1 === c1 && p.c2 === c2)) {
        positions.push(p);
      }
    }
    positions.push({ c1, c2, label: 'center' });

    // Edge midpoints for normal/dense (if large enough)
    if (spacing !== 'sparse' && width >= edgeInset * 4 && height >= edgeInset * 4) {
      positions.push(
        { c1, c2: bounds.min2 + edgeInset, label: 'mid-bottom' },
        { c1, c2: bounds.max2 - edgeInset, label: 'mid-top' },
        { c1: bounds.min1 + edgeInset, c2, label: 'mid-left' },
        { c1: bounds.max1 - edgeInset, c2, label: 'mid-right' }
      );

      // 1/3 points for dense
      if (spacing === 'dense') {
        const oneThird1 = bounds.min1 + width / 3;
        const twoThird1 = bounds.min1 + (2 * width) / 3;
        positions.push(
          { c1: oneThird1, c2: bounds.min2 + edgeInset, label: '1/3-bottom-left' },
          { c1: twoThird1, c2: bounds.min2 + edgeInset, label: '1/3-bottom-right' },
          { c1: oneThird1, c2: bounds.max2 - edgeInset, label: '1/3-top-left' },
          { c1: twoThird1, c2: bounds.max2 - edgeInset, label: '1/3-top-right' }
        );
      }
    }

    return positions;
  }

  /**
   * Cross-section of the model at a cut plane, as a manifold CrossSection in a
   * native 2D frame, plus mappings to/from the face (c1,c2) coordinates used by
   * the hole loops. `slice` only cuts at Z, so X/Y cuts rotate the cut axis to
   * Z first; the returned mappings undo that for points. Caller must delete the
   * returned `section`.
   *
   * Face coordinate convention: x-cut (c1,c2)=(y,z); y-cut (x,z); z-cut (x,y).
   * IMPORTANT: toFace and toNative MUST stay exact inverses of each other.
   *
   * CONFIRMED MAPPING (validated against the model's true face extents on
   * helmet.stl, all three axes; round-trip OK):
   *   z-cut: identity. native (n0,n1) = face (x,y); slice(cutPosition).
   *   x-cut: rotate [0, 90, 0]; slice(-cutPosition).
   *          native (n0,n1) = (z, y) -> face (c1,c2)=(y,z) via toFace=[n1,n0].
   *   y-cut: rotate [-90, 0, 0]; slice(-cutPosition).
   *          native (n0,n1) = (x, z) -> face (c1,c2)=(x,z) via toFace=[n0,n1].
   * Slice c1/c2 extents matched the model's (y,z)/(x,z)/(x,y) extents within
   * ~1.6mm, with correct sign and axis order. No sign/order changes were needed.
   */
  private sliceCrossSection(
    manifold: any,
    Manifold: any,
    CrossSection: any,
    cutPosition: number,
    axis: 'x' | 'y' | 'z',
  ): {
    section: any;
    toFace: (n: [number, number]) => [number, number];
    toNative: (c1: number, c2: number) => [number, number];
  } {
    if (axis === 'z') {
      return {
        section: manifold.slice(cutPosition),
        toFace: (n) => [n[0], n[1]],
        toNative: (c1, c2) => [c1, c2],
      };
    }
    if (axis === 'x') {
      // Rotate +90° about Y so the cut axis (x) maps onto z, then slice.
      const rot = manifold.rotate([0, 90, 0]);
      const section = rot.slice(-cutPosition);
      rot.delete();
      return {
        section,
        toFace: (n) => [n[1], n[0]],
        toNative: (c1, c2) => [c2, c1],
      };
    }
    // axis === 'y': rotate -90° about X so y maps onto z, then slice.
    const rot = manifold.rotate([-90, 0, 0]);
    const section = rot.slice(-cutPosition);
    rot.delete();
    return {
      section,
      toFace: (n) => [n[0], n[1]],
      toNative: (c1, c2) => [c1, c2],
    };
  }

  /**
   * Clip a cut plane's shared cross-section to one grid cell's rectangle
   * (mapped into the slice's native frame). Caller must delete the returned
   * CrossSection; the shared `sliced.section` is left alive for other cells.
   */
  private clipSliceToCell(
    CrossSection: any,
    sliced: SlicedPlane,
    cell: { min1: number; max1: number; min2: number; max2: number },
  ): any {
    // Cell rectangle in the native frame (mapping is axis-aligned, so map the
    // corners and take min/max).
    const corners = [
      sliced.toNative(cell.min1, cell.min2), sliced.toNative(cell.min1, cell.max2),
      sliced.toNative(cell.max1, cell.min2), sliced.toNative(cell.max1, cell.max2),
    ];
    const nminX = Math.min(...corners.map(c => c[0])), nmaxX = Math.max(...corners.map(c => c[0]));
    const nminY = Math.min(...corners.map(c => c[1])), nmaxY = Math.max(...corners.map(c => c[1]));
    // Every CrossSection op returns a new WASM object that must be freed.
    const square = CrossSection.square([nmaxX - nminX, nmaxY - nminY], false);
    const rect = square.translate([nminX, nminY]);
    square.delete();
    const clipped = sliced.section.intersect(rect);
    rect.delete();
    return clipped;
  }

  /**
   * Exact material bounding box at a cut plane within one grid cell, measured
   * on the shared 2D cross-section (a cheap rectangle clip per cell). Replaces
   * the old 3D probe machinery, which quantized bounds to a 2mm sample grid
   * (drifting hole candidates 1-2mm) and missed hollow shells whose walls fell
   * between probes. Returns face (c1,c2) bounds, or null when the cell has no
   * material at this plane.
   */
  private sliceBoundsInCell(
    CrossSection: any,
    sliced: SlicedPlane,
    cell: { min1: number; max1: number; min2: number; max2: number },
  ): { min1: number; max1: number; min2: number; max2: number } | null {
    const clipped = this.clipSliceToCell(CrossSection, sliced, cell);
    if (clipped.area() <= 1e-9) {
      clipped.delete();
      return null;
    }
    const b = clipped.bounds();
    clipped.delete();
    const [c1a, c2a] = sliced.toFace([b.min[0], b.min[1]]);
    const [c1b, c2b] = sliced.toFace([b.max[0], b.max[1]]);
    return {
      min1: Math.min(c1a, c1b), max1: Math.max(c1a, c1b),
      min2: Math.min(c2a, c2b), max2: Math.max(c2a, c2b),
    };
  }

  /**
   * Contour-driven hole candidates for one cut plane × section. Clips the cut
   * plane's shared cross-section to the section rectangle, erodes it so a
   * dowel fits laterally by construction, splits into connected pieces, and
   * Poisson-disk fills each piece at spacing S. Returns face (c1,c2) points.
   *
   * Every hole is drilled at the FULL requested radius or not at all (an
   * undersized hole can't take the pin), so all erosion tiers use the full
   * radius and only vary the extra edge buffer. Walls too thin for the
   * requested diameter simply yield no candidates there.
   */
  private contourHolePositions(
    CrossSection: any,
    sliced: SlicedPlane,
    cutPosition: number,
    axis: 'x' | 'y' | 'z',
    bounds: { min1: number; max1: number; min2: number; max2: number },
    spacing: 'sparse' | 'normal' | 'dense',
    holeRadius: number,
  ): Array<{ c1: number; c2: number; label: string }> {
    const S = spacing === 'sparse' ? 14 : spacing === 'normal' ? 10 : 7;
    const perFaceCap = spacing === 'dense' ? 60 : 40;
    const toFace = sliced.toFace;

    const clipped = this.clipSliceToCell(CrossSection, sliced, bounds);

    // Keep dowel centres a buffer away from the cut-face edges so a dowel can't
    // cut through a nearby surface as the wall curves over its depth. Erode by
    // (radius + buffer); if that leaves little core (thin wall), fall back to a
    // smaller buffer. The radius is always the full requested one, so a wall
    // too thin for the dowel at the smallest buffer gets no candidates at all.
    // (The section is clipped to the cell first, so this erosion also keeps
    // centres clear of perpendicular cut planes.)
    const edgeBuffer = 1.5;
    // Never erode by less than the validation probe's lateral margin: fitDowel
    // rejects any candidate whose (radius + LATERAL_MARGIN) probe pokes out,
    // so points placed closer to the surface than that are doomed — eroding
    // with b=0 used to fill thin faces with candidates that were then rejected
    // one by one, yielding zero holes.
    const minBuffer = ManifoldSplitter.LATERAL_MARGIN + 0.1;
    const buffers = [edgeBuffer, edgeBuffer * 0.5, minBuffer];
    // Attempts are ordered most-conservative first (full edge buffer). Don't
    // greedily take the first that leaves ANY area: on a thin shell the full
    // buffer erodes the section down to a sliver while a gentler erosion keeps
    // a large usable region. Compare every attempt and pick the most-buffered
    // one that still retains a healthy share of the material the gentlest
    // erosion preserves — so thick walls keep the full safety buffer and thin
    // walls fall back automatically instead of starving placement.
    const eroded = buffers.map(b => {
      const c = clipped.offset(-(holeRadius + b), 'Round').simplify();
      return { c, area: c.area() };
    });
    clipped.delete();
    const bestArea = Math.max(...eroded.map(e => e.area));
    let core: any = null;
    if (bestArea > 1e-6) {
      const target = bestArea * 0.5;
      const pick = eroded.find(e => e.area >= target) ?? eroded.find(e => e.area > 1e-6)!;
      core = pick.c;
    }
    for (const e of eroded) { if (e.c !== core) e.c.delete(); }

    if (!core) {
      if (process.env.HOLE_DIAG) {
        console.error(`HOLEDIAG_THINWALL axis=${axis} cut=${cutPosition.toFixed(1)} — wall thinner than dowel, skipped`);
      }
      return [];
    }

    // Sample each connected piece so disconnected ribbons all get covered.
    const pieces: any[] = core.decompose();
    const toSample = pieces.length > 0 ? pieces : [core];
    const out: Array<{ c1: number; c2: number; label: string }> = [];
    let li = 0;
    for (const piece of toSample) {
      const polys = piece.toPolygons() as Array<Array<[number, number]>>;
      if (polys.length) {
        let mnx = Infinity, mxx = -Infinity, mny = Infinity, mxy = -Infinity;
        for (const poly of polys) for (const v of poly) {
          mnx = Math.min(mnx, v[0]); mxx = Math.max(mxx, v[0]);
          mny = Math.min(mny, v[1]); mxy = Math.max(mxy, v[1]);
        }
        const pts = coverRegion(polys, S, { minX: mnx, minY: mny, maxX: mxx, maxY: mxy }, makeRng(1 + li));
        for (const p of pts) {
          const [c1, c2] = toFace(p);
          out.push({ c1, c2, label: `c${li++}` });
        }
      }
      if (piece !== core) piece.delete();
    }
    core.delete();

    // Even spread already; if over the cap, keep a uniform stride subset.
    let points = out;
    if (out.length > perFaceCap) {
      const stride = out.length / perFaceCap;
      points = Array.from({ length: perFaceCap }, (_, i) => out[Math.floor(i * stride)]);
      if (process.env.HOLE_DIAG) {
        console.error(`HOLEDIAG_CAP axis=${axis} cut=${cutPosition.toFixed(1)} ${out.length}->${perFaceCap}`);
      }
    }
    if (process.env.HOLE_DIAG) {
      console.error(`HOLEDIAG_FACE axis=${axis} cut=${cutPosition.toFixed(1)} span1=${(bounds.max1 - bounds.min1).toFixed(1)} span2=${(bounds.max2 - bounds.min2).toFixed(1)} S=${S} candidates=${points.length}`);
      points.forEach((p, i) => console.error(`HOLEDIAG_CAND axis=${axis} cut=${cutPosition.toFixed(1)} idx=${i} c1=${p.c1.toFixed(1)} c2=${p.c2.toFixed(1)}`));
    }
    return points;
  }

  /**
   * Fill holes in a mesh by finding boundary edge loops and creating fan triangles.
   * Returns expanded vertex/triangle arrays (triangle soup) ready for Mesh.merge().
   */
  private fillMeshHoles(
    vertices: Float32Array,
    triangles: Uint32Array
  ): { vertices: Float32Array; triangles: Uint32Array; holesFilled: number; fillTriangles: number } {
    const numTris = triangles.length / 3;

    // Build directed edge count map
    const directedEdgeCount = new Map<string, number>();

    for (let i = 0; i < numTris; i++) {
      const v0 = triangles[i * 3];
      const v1 = triangles[i * 3 + 1];
      const v2 = triangles[i * 3 + 2];

      for (const [a, b] of [[v0, v1], [v1, v2], [v2, v0]]) {
        const key = `${a}->${b}`;
        directedEdgeCount.set(key, (directedEdgeCount.get(key) || 0) + 1);
      }
    }

    // Find boundary edges (a->b exists but b->a does not) using multimap
    const boundaryNext = new Map<number, number[]>();

    for (const [key] of directedEdgeCount) {
      const parts = key.split('->');
      const from = parseInt(parts[0]);
      const to = parseInt(parts[1]);
      if (!directedEdgeCount.has(`${to}->${from}`)) {
        if (!boundaryNext.has(from)) boundaryNext.set(from, []);
        boundaryNext.get(from)!.push(to);
      }
    }

    let totalBoundary = 0;
    for (const [, targets] of boundaryNext) totalBoundary += targets.length;

    if (totalBoundary === 0) {
      // No boundary edges — mesh is already closed, return as soup
      const soupV = new Float32Array(numTris * 9);
      const soupT = new Uint32Array(numTris * 3);
      for (let i = 0; i < numTris; i++) {
        for (let v = 0; v < 3; v++) {
          const srcIdx = triangles[i * 3 + v] * 3;
          const dstIdx = (i * 3 + v) * 3;
          soupV[dstIdx] = vertices[srcIdx];
          soupV[dstIdx + 1] = vertices[srcIdx + 1];
          soupV[dstIdx + 2] = vertices[srcIdx + 2];
          soupT[i * 3 + v] = i * 3 + v;
        }
      }
      return { vertices: soupV, triangles: soupT, holesFilled: 0, fillTriangles: 0 };
    }

    this.log(`Found ${totalBoundary} boundary edges, tracing loops...`);

    // Chain boundary edges into loops
    const loops: number[][] = [];
    const usedEdges = new Set<string>();

    for (const [start] of boundaryNext) {
      const targets = boundaryNext.get(start);
      if (!targets) continue;

      for (const firstNext of targets) {
        const edgeKey = `${start}->${firstNext}`;
        if (usedEdges.has(edgeKey)) continue;

        const loop = [start];
        usedEdges.add(edgeKey);
        let current = firstNext;

        while (current !== start) {
          loop.push(current);
          const nexts = boundaryNext.get(current);
          if (!nexts) break;

          let found = false;
          for (const next of nexts) {
            const ek = `${current}->${next}`;
            if (!usedEdges.has(ek)) {
              usedEdges.add(ek);
              current = next;
              found = true;
              break;
            }
          }

          if (!found) break;
        }

        if (current === start && loop.length >= 3) {
          loops.push(loop);
        }
      }
    }

    this.log(`Found ${loops.length} boundary loops (${loops.map(l => l.length + ' verts').join(', ')})`);

    // Create fan triangles to fill each hole
    const fillTris: number[] = [];
    for (const loop of loops) {
      const n = loop.length;
      for (let i = 1; i < n - 1; i++) {
        fillTris.push(loop[0], loop[i + 1], loop[i]);
      }
    }

    this.log(`Created ${fillTris.length / 3} fill triangles to close ${loops.length} holes`);

    // Combine original + fill triangles, output as triangle soup
    const totalTriCount = numTris + fillTris.length / 3;
    const allTriangles = new Uint32Array(totalTriCount * 3);
    allTriangles.set(triangles);
    allTriangles.set(new Uint32Array(fillTris), triangles.length);

    const soupV = new Float32Array(totalTriCount * 9);
    const soupT = new Uint32Array(totalTriCount * 3);
    for (let i = 0; i < totalTriCount; i++) {
      for (let v = 0; v < 3; v++) {
        const srcIdx = allTriangles[i * 3 + v] * 3;
        const dstIdx = (i * 3 + v) * 3;
        soupV[dstIdx] = vertices[srcIdx];
        soupV[dstIdx + 1] = vertices[srcIdx + 1];
        soupV[dstIdx + 2] = vertices[srcIdx + 2];
        soupT[i * 3 + v] = i * 3 + v;
      }
    }

    return {
      vertices: soupV,
      triangles: soupT,
      holesFilled: loops.length,
      fillTriangles: fillTris.length / 3,
    };
  }

  /**
   * Repair a non-manifold STL mesh by filling holes and merging vertices
   */
  async repairSTL(options: {
    inputPath: string;
    outputPath: string;
    onProgress?: (percent: number, message: string) => Promise<void>;
  }): Promise<RepairResult> {
    this.onProgress = options.onProgress as any;
    this.log('Starting STL repair...');

    let manifold: any = null;

    try {
      const manifoldModule = await this.initManifold();
      const { Manifold } = manifoldModule;

      await this.reportProgress(10, 'Parsing STL file');
      const mesh = await this.parseSTLFile(options.inputPath);

      const originalVertices = mesh.vertices.length / 3;
      const originalTriangles = mesh.triangles.length / 3;

      await this.reportProgress(30, 'Checking mesh status');

      // Create mesh object and try to create a Manifold
      const meshObj = new manifoldModule.Mesh({
        vertProperties: mesh.vertices,
        triVerts: mesh.triangles,
        numProp: 3,
      });

      // Try creating Manifold — if it throws, the mesh needs repair
      let originalStatus = 'NoError';
      try {
        manifold = new Manifold(meshObj);
        // If we get here, mesh is already valid
        manifold.delete();
        manifold = null;
        this.log('Mesh is already manifold, no repair needed');
        await this.reportProgress(100, 'Mesh is already valid');
        return {
          success: true,
          wasRepaired: false,
          report: {
            originalStatus,
            repairedStatus: originalStatus,
            originalVertices,
            repairedVertices: originalVertices,
            originalTriangles,
            repairedTriangles: originalTriangles,
          },
        };
      } catch (manifoldError: any) {
        originalStatus = manifoldError.message || String(manifoldError);
        this.log(`Mesh is not manifold (${originalStatus}), attempting repair via merge()`);
      }

      await this.reportProgress(50, 'Filling mesh holes and rebuilding topology');

      const filled = this.fillMeshHoles(mesh.vertices, mesh.triangles);
      this.log(`Hole fill: ${filled.holesFilled} holes, ${filled.fillTriangles} fill triangles`);

      const soupMesh = new manifoldModule.Mesh({
        vertProperties: filled.vertices,
        triVerts: filled.triangles,
        numProp: 3,
      });

      await this.reportProgress(60, 'Merging coincident vertices');
      soupMesh.merge();

      await this.reportProgress(70, 'Validating repaired mesh');
      try {
        manifold = new Manifold(soupMesh);
      } catch (retryError: any) {
        const repairedStatus = retryError.message || String(retryError);
        this.log(`Repair failed, still not manifold: ${repairedStatus}`);
        return {
          success: false,
          wasRepaired: false,
          report: {
            originalStatus,
            repairedStatus,
            originalVertices,
            repairedVertices: originalVertices,
            originalTriangles,
            repairedTriangles: originalTriangles,
          },
          error: `Repair could not fix the mesh: ${repairedStatus}`,
        };
      }

      // Extract repaired mesh
      await this.reportProgress(80, 'Exporting repaired mesh');
      const repairedMesh = manifold.getMesh();
      const repairedVertices = repairedMesh.vertProperties.length / 3;
      const repairedTriangles = repairedMesh.triVerts.length / 3;

      const stlMesh: STLMesh = {
        vertices: repairedMesh.vertProperties,
        triangles: repairedMesh.triVerts,
        bounds: mesh.bounds,
      };

      await this.writeSTLFile(stlMesh, options.outputPath);
      manifold.delete();
      manifold = null;

      this.log(`Repair successful: ${originalVertices} -> ${repairedVertices} vertices, ${originalTriangles} -> ${repairedTriangles} triangles`);
      await this.reportProgress(100, 'Repair complete');

      return {
        success: true,
        wasRepaired: true,
        outputPath: options.outputPath,
        report: {
          originalStatus,
          repairedStatus: 'NoError',
          originalVertices,
          repairedVertices,
          originalTriangles,
          repairedTriangles,
        },
      };
    } catch (error) {
      this.log(`Repair error: ${error}`);
      return {
        success: false,
        wasRepaired: false,
        report: {
          originalStatus: 'Unknown',
          repairedStatus: 'Unknown',
          originalVertices: 0,
          repairedVertices: 0,
          originalTriangles: 0,
          repairedTriangles: 0,
        },
        error: `Repair failed: ${error instanceof Error ? error.message : error}`,
      };
    } finally {
      try {
        if (manifold) manifold.delete();
      } catch (cleanupError) {
        console.error('Error during repair WASM cleanup:', cleanupError);
      }
    }
  }

  /**
   * Split STL using manifold-3d
   */
  /**
   * Convert a manifold-3d mesh into our STLMesh format, computing bounds.
   * Returns null for an empty mesh.
   */
  private meshToSTL(partMesh: { vertProperties: Float32Array; triVerts: Uint32Array }): STLMesh | null {
    const vertices = partMesh.vertProperties;
    if (!vertices || vertices.length === 0) return null;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < vertices.length; i += 3) {
      minX = Math.min(minX, vertices[i]);
      maxX = Math.max(maxX, vertices[i]);
      minY = Math.min(minY, vertices[i + 1]);
      maxY = Math.max(maxY, vertices[i + 1]);
      minZ = Math.min(minZ, vertices[i + 2]);
      maxZ = Math.max(maxZ, vertices[i + 2]);
    }

    return {
      vertices,
      triangles: partMesh.triVerts,
      bounds: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
    };
  }

  // Break-through guard: a dowel must leave at least this much wall beyond its
  // tip on each side, and a probe extending that far must be this embedded in
  // the solid, or the dowel would punch out of a too-thin part.
  private static readonly DOWEL_MARGIN = 0.7;
  private static readonly EMBED_THRESHOLD = 0.96;
  // Lateral clearance: probe a cylinder this much FATTER than the dowel.
  // A dowel drilled along the cut axis sits in a curved wall; as the wall
  // curves over the dowel's length the dowel can poke out through the wall
  // FACE even when it is fully embedded along the axis (the poked sliver is
  // a tiny volume fraction the thin axial probe misses). Requiring a fatter
  // probe to stay embedded enforces real solid material all around the
  // dowel over its whole length, catching this lateral break-out directly.
  private static readonly LATERAL_MARGIN = 0.5;

  // A disconnected chunk touching a cut plane and thinner than this along the
  // cut axis counts as a sliver the cut should avoid making.
  private static readonly SLIVER_THICKNESS = 5;
  // Search step and extra clearance when sliding a cut off a feature.
  private static readonly SLIVER_STEP = 0.5;
  private static readonly SLIVER_CLEARANCE = 1;

  /**
   * Thin disconnected chunks a cut at `pos` on `axis` would create: components
   * of either half that touch the cut plane, are not their half's main body,
   * and extend less than SLIVER_THICKNESS from the plane. Returns their total
   * volume (0 = clean cut).
   */
  private sliverVolumeAtCut(manifold: any, axis: 0 | 1 | 2, pos: number): number {
    const normal: [number, number, number] = [0, 0, 0];
    let total = 0;
    for (const sign of [-1, 1]) {
      normal[axis] = sign;
      const half = manifold.trimByPlane(normal, sign * pos);
      const comps: any[] = half.decompose();
      if (comps.length > 1) {
        const vols = comps.map(c => c.volume());
        const main = vols.indexOf(Math.max(...vols));
        comps.forEach((c, i) => {
          if (i === main || vols[i] < MIN_PART_VOLUME) return;
          const bb = c.boundingBox();
          const touchesCut = sign < 0 ? bb.max[axis] >= pos - 1e-3 : bb.min[axis] <= pos + 1e-3;
          const thickness = bb.max[axis] - bb.min[axis];
          if (touchesCut && thickness < ManifoldSplitter.SLIVER_THICKNESS) total += vols[i];
        });
      }
      for (const c of comps) c.delete();
      half.delete();
    }
    return total;
  }

  /**
   * Adjust interior cut boundaries (in place) so no cut shaves a thin sliver
   * off a separate feature. Each cut may slide only within the window that
   * keeps every piece <= maxDim; candidates are tried nearest-first and the
   * first clean one wins (pushed SLIVER_CLEARANCE further if that is clean
   * too, so the feature doesn't end up flush against the cut). If no clean
   * position exists the cut stays where it was.
   */
  private avoidSliverCuts(manifold: any, boundaries: number[], axis: 0 | 1 | 2, maxDim: number): void {
    const n = boundaries.length - 1;
    const end = boundaries[n];
    const step = ManifoldSplitter.SLIVER_STEP;
    const axisName = 'XYZ'[axis];
    for (let i = 1; i < n; i++) {
      // Earlier cuts may have moved toward the start; keep this piece legal.
      const nominal = Math.min(boundaries[i], boundaries[i - 1] + maxDim);
      boundaries[i] = nominal;
      if (this.sliverVolumeAtCut(manifold, axis, nominal) === 0) continue;

      // Window: this piece <= maxDim, and the remaining pieces still fit.
      const lo = Math.max(boundaries[i - 1] + ManifoldSplitter.SLIVER_THICKNESS, end - (n - i) * maxDim);
      const hi = Math.min(boundaries[i - 1] + maxDim, end - ManifoldSplitter.SLIVER_THICKNESS);
      let chosen: number | null = null;
      for (let k = 1; chosen === null; k++) {
        const down = nominal - k * step, up = nominal + k * step;
        if (down < lo && up > hi) break;
        for (const cand of [down, up]) {
          if (cand < lo || cand > hi) continue;
          if (this.sliverVolumeAtCut(manifold, axis, cand) > 0) continue;
          const further = cand + Math.sign(cand - nominal) * ManifoldSplitter.SLIVER_CLEARANCE;
          chosen = further >= lo && further <= hi && this.sliverVolumeAtCut(manifold, axis, further) === 0
            ? further : cand;
          break;
        }
      }
      if (chosen === null) {
        this.log(`⚠ ${axisName} cut at ${nominal.toFixed(1)} leaves a thin sliver; no sliver-free position within the size limit`);
      } else {
        this.log(`↔ Moved ${axisName} cut ${nominal.toFixed(1)} → ${chosen.toFixed(1)} to avoid shaving a thin sliver off a separate feature`);
        boundaries[i] = chosen;
      }
    }
  }

  /**
   * For one candidate point, find the deepest depth (full, 2/3, 1/3) at which
   * a FULL-SIZE dowel's lateral-clearance probe (radius + LATERAL_MARGIN)
   * stays embedded in `solid`. The dowel is never narrower than the requested
   * radius — a hole the pin can't enter is worse than no hole — so walls too
   * thin for the requested diameter get none. `place(r, len)` builds a
   * cylinder oriented along the drill axis, centred on the cut point, so the
   * same function makes both the probe and the final dowel.
   */
  private fitDowel(
    solid: any,
    place: (r: number, len: number) => any,
    opts: { holeRadius: number; holeDepth: number },
  ): { radius: number; depth: number } | null {
    const dowelMargin = ManifoldSplitter.DOWEL_MARGIN;
    const embedThreshold = ManifoldSplitter.EMBED_THRESHOLD;
    const probeRadius = opts.holeRadius + ManifoldSplitter.LATERAL_MARGIN;
    const depths = [opts.holeDepth, opts.holeDepth * (2 / 3), opts.holeDepth / 3];
    // Cheap hopeless-check: every depth's probe contains the shallowest one,
    // so each misses at least as much ABSOLUTE volume as it does. If even the
    // shallowest probe is missing more material than the DEEPEST probe is
    // allowed to miss, no depth can pass — skip the rest. Compare absolute
    // missing volume, not the embed ratio: a small void is a large fraction
    // of a short probe but negligible for the full-length one, and a ratio
    // test here wrongly rejects candidates the full dowel fits.
    {
      const probe = place(probeRadius, 2 * (depths[depths.length - 1] + dowelMargin));
      const inside = probe.intersect(solid);
      const missing = probe.volume() - inside.volume();
      inside.delete();
      probe.delete();
      const deepest = place(probeRadius, 2 * (depths[0] + dowelMargin));
      const allowedMissing = (1 - embedThreshold) * deepest.volume();
      deepest.delete();
      if (missing > allowedMissing) return null;
    }
    for (const d of depths) {
      const probe = place(probeRadius, 2 * (d + dowelMargin));
      const inside = probe.intersect(solid);
      const embedded = inside.volume() / probe.volume();
      inside.delete();
      probe.delete();
      if (embedded >= embedThreshold) return { radius: opts.holeRadius, depth: d };
    }
    return null;
  }

  async splitSTL(options: ProcessingOptions): Promise<ProcessingResult> {
    // Store progress + cancellation callbacks
    this.onProgress = options.onProgress;
    this.shouldCancel = options.shouldCancel;

    this.log('Starting Manifold STL splitting...');
    this.log('Options:', options);
    await this.reportProgress(25, 'Initializing STL processor');

    // Track objects that need cleanup (only Manifold objects, not Mesh)
    let manifold: any = null;
    let manifoldWithHoles: any = null;

    try {
      // Initialize manifold module
      const manifoldModule = await this.initManifold();
      const { Manifold, CrossSection } = manifoldModule;

      // Parse input STL
      await this.reportProgress(27, `Parsing STL file: ${path.basename(options.inputPath)}`);
      const mesh = await this.parseSTLFile(options.inputPath);
      this.log('Mesh bounds:', mesh.bounds);

      const triangleCount = mesh.triangles.length / 3;
      await this.reportProgress(30, `Loaded ${triangleCount.toLocaleString()} triangles`);

      // Create manifold from mesh
      this.log('Creating manifold...');

      // Create a mesh object first (Mesh objects don't need .delete(), they're JS objects)
      const meshObj = new manifoldModule.Mesh({
        vertProperties: mesh.vertices,
        triVerts: mesh.triangles,
        numProp: 3
      });

      try {
        manifold = new Manifold(meshObj);
      } catch (manifoldError: any) {
        const errorMsg = manifoldError.message || String(manifoldError);
        this.log(`Mesh is not manifold (${errorMsg}), attempting auto-repair via hole filling...`);

        const filled = this.fillMeshHoles(mesh.vertices, mesh.triangles);
        this.log(`Hole fill: ${filled.holesFilled} holes, ${filled.fillTriangles} fill triangles`);

        const soupMesh = new manifoldModule.Mesh({
          vertProperties: filled.vertices,
          triVerts: filled.triangles,
          numProp: 3,
        });

        soupMesh.merge();
        this.log('Merged coincident vertices, attempting Manifold construction...');

        try {
          manifold = new Manifold(soupMesh);
        } catch (retryError: any) {
          throw new Error(`Input mesh is not a valid manifold: ${errorMsg}. Auto-repair failed: ${retryError.message || retryError}`);
        }

        this.log(`Auto-repair successful! Mesh is now valid (was: ${errorMsg})`);
      }

      console.log('Manifold created successfully. Volume:', manifold.volume());

      // Calculate split dimensions using balanced approach
      const bounds = mesh.bounds;
      const modelSize = [
        bounds.max[0] - bounds.min[0],
        bounds.max[1] - bounds.min[1],
        bounds.max[2] - bounds.min[2]
      ];

      // Calculate sections and actual piece sizes using balanced distribution (if enabled)
      const calculateBalancedSplit = (size: number, maxDim: number) => {
        const numSections = Math.max(1, Math.ceil(size / maxDim));

        if (options.balancedCutting) {
          const remainder = size % maxDim;
          const shouldBalance = remainder > 0 && remainder < maxDim * 0.5;

          // If we should balance, distribute evenly; otherwise use the naive approach
          const actualPieceSize = shouldBalance ? size / numSections : maxDim;
          return { numSections, pieceSize: actualPieceSize };
        } else {
          // Regular cutting: use max dimension
          return { numSections, pieceSize: maxDim };
        }
      };

      const xSplit = calculateBalancedSplit(modelSize[0], options.dimensions.x);
      const ySplit = calculateBalancedSplit(modelSize[1], options.dimensions.y);
      const zSplit = calculateBalancedSplit(modelSize[2], options.dimensions.z);

      const sections = {
        x: xSplit.numSections,
        y: ySplit.numSections,
        z: zSplit.numSections
      };

      const pieceSizes = {
        x: xSplit.pieceSize,
        y: ySplit.pieceSize,
        z: zSplit.pieceSize
      };

      console.log('Model size:', modelSize);
      console.log('Split sections:', sections);
      console.log('Piece sizes:', pieceSizes);

      // Build boundary arrays for cutting
      // These arrays define the exact positions of cuts along each axis
      let xBoundaries: number[];
      let yBoundaries: number[];
      let zBoundaries: number[];

      if (options.splitPositions) {
        // Custom split positions mode
        // Positions are offsets from the model's min bound (in mm), convert to
        // absolute coordinates. Offsets outside the model arrive in practice —
        // the client persists manual positions across model changes — and
        // duplicates make zero-width cells, so both are dropped (with a log)
        // rather than building a non-monotonic boundary array that yields
        // negative-size cutting boxes and phantom sections.
        const sanitize = (positions: number[], size: number, axis: string) => {
          const eps = 1e-6;
          const valid = [...new Set(positions)]
            .filter(p => p > eps && p < size - eps)
            .sort((a, b) => a - b);
          if (valid.length !== positions.length) {
            this.log(`⚠ Ignored ${positions.length - valid.length} ${axis} split position(s) outside the model (0..${size.toFixed(1)}mm) or duplicated`);
          }
          return valid;
        };
        const sortedX = sanitize(options.splitPositions.x, modelSize[0], 'X');
        const sortedY = sanitize(options.splitPositions.y, modelSize[1], 'Y');
        const sortedZ = sanitize(options.splitPositions.z, modelSize[2], 'Z');

        xBoundaries = [bounds.min[0], ...sortedX.map(p => bounds.min[0] + p), bounds.max[0]];
        yBoundaries = [bounds.min[1], ...sortedY.map(p => bounds.min[1] + p), bounds.max[1]];
        zBoundaries = [bounds.min[2], ...sortedZ.map(p => bounds.min[2] + p), bounds.max[2]];

        // Override sections to match custom boundaries
        sections.x = xBoundaries.length - 1;
        sections.y = yBoundaries.length - 1;
        sections.z = zBoundaries.length - 1;

        this.log(`Custom split positions: X=${sortedX.length} cuts, Y=${sortedY.length} cuts, Z=${sortedZ.length} cuts`);
      } else {
        // Uniform mode - build boundaries from pieceSizes
        xBoundaries = [];
        for (let i = 0; i <= sections.x; i++) {
          xBoundaries.push(Math.min(bounds.min[0] + i * pieceSizes.x, bounds.max[0]));
        }
        yBoundaries = [];
        for (let i = 0; i <= sections.y; i++) {
          yBoundaries.push(Math.min(bounds.min[1] + i * pieceSizes.y, bounds.max[1]));
        }
        zBoundaries = [];
        for (let i = 0; i <= sections.z; i++) {
          zBoundaries.push(Math.min(bounds.min[2] + i * pieceSizes.z, bounds.max[2]));
        }
      }

      // Sliver avoidance (uniform + balanced mode only; manual positions and
      // regular cutting are taken literally). A cut that lands a few mm inside
      // a feature lying otherwise wholly on one side — one foot of a figurine,
      // say — shaves off a thin slab that becomes its own useless part. Slide
      // such a cut to the nearest position that doesn't, never letting any
      // piece exceed the max dimension.
      if (!options.splitPositions && options.balancedCutting) {
        const maxDims = [options.dimensions.x, options.dimensions.y, options.dimensions.z];
        [xBoundaries, yBoundaries, zBoundaries].forEach((boundaries, axis) => {
          this.avoidSliverCuts(manifold, boundaries, axis as 0 | 1 | 2, maxDims[axis]);
        });
      }

      // Interior cut planes actually used, as offsets from the model's min
      // bound (same convention as `splitPositions`).
      const cutPositions = {
        x: xBoundaries.slice(1, -1).map(b => b - bounds.min[0]),
        y: yBoundaries.slice(1, -1).map(b => b - bounds.min[1]),
        z: zBoundaries.slice(1, -1).map(b => b - bounds.min[2]),
      };

      // Create alignment holes BEFORE cutting if enabled
      manifoldWithHoles = manifold; // Start with reference to original

      // Every hole actually drilled (always the requested radius; depth may be
      // reduced to 2/3 or 1/3 on thin parts) — reported in the result so
      // callers can flag shallow holes.
      const drilledHoles: NonNullable<ProcessingResult['holes']> = [];

      if (options.alignmentHoles?.enabled) {
        this.log('Creating alignment holes before cutting...');
        const holeRadius = (options.alignmentHoles.diameter || 1.8) / 2;
        const holeDepth = options.alignmentHoles.depth || 3;
        const spacing = options.alignmentHoles.spacing || 'normal';
        // Intensive material-following placement vs. the fast bounding-box grid.
        const useAdaptiveHoles = options.alignmentHoles.adaptivePlacement === true;

        // Strategic hole placement: corners + center + midpoints (grid mode)
        const edgeInset = holeRadius * 2.5; // Distance from edges for hole placement
        // Minimum centre distance between two holes on one plane: their walls
        // must be LATERAL_MARGIN apart, the same clearance the probe demands
        // from any other surface.
        const minHoleSep = 2 * holeRadius + ManifoldSplitter.LATERAL_MARGIN;
        // Minimum distance from a hole centre to a PERPENDICULAR cut plane (a
        // cell edge that is not the model's outer boundary). The embed probe
        // runs on the uncut solid, which continues across that plane, so it
        // cannot see that the hole would end up next to a cut face.
        const cutEdgeClearance = holeRadius + ManifoldSplitter.LATERAL_MARGIN;
        const spacingDesc = spacing === 'sparse' ? 'corners + center' :
                           spacing === 'normal' ? 'corners + center + midpoints' :
                           'corners + center + midpoints + 1/3 points';
        this.log(`Strategic hole placement (${spacing}): ${spacingDesc}`);
        this.log(`Break-through guard: ≥${holeDepth}mm/side + ${ManifoldSplitter.DOWEL_MARGIN}mm wall, probe embed ≥${ManifoldSplitter.EMBED_THRESHOLD * 100}%`);

        // Calculate total cuts for progress tracking
        const totalCuts = (sections.x - 1) * sections.y * sections.z +
                           (sections.y - 1) * sections.x * sections.z +
                           (sections.z - 1) * sections.x * sections.y;
        let completedCuts = 0;

        await this.reportProgress(35, `Creating alignment holes (0/${totalCuts} cuts)`);
        // Advance progress after each grid cell, including cells with no
        // material at the cut, so the hole phase always ends at 70%.
        const bumpProgress = async () => {
          completedCuts++;
          const holeProgress = 35 + (completedCuts / totalCuts) * 35; // 35-70%
          await this.reportProgress(holeProgress, `Creating alignment holes: ${completedCuts}/${totalCuts} cuts`);
        };

        // One drilling pass per axis. Each plan describes how face (c1,c2)
        // coordinates map onto model axes for that cut direction — the drilling
        // logic itself is identical for X, Y and Z cuts.
        const axisPlans: Array<{
          axis: 'x' | 'y' | 'z';
          cutB: number[]; p1B: number[]; p2B: number[];
          nCut: number; n1: number; n2: number;
          names: [string, string];
          rotation: [number, number, number];
          toXYZ: (cut: number, c1: number, c2: number) => [number, number, number];
          idx: (i: number, s1: number, s2: number) => string;
        }> = [
          {
            axis: 'x', cutB: xBoundaries, p1B: yBoundaries, p2B: zBoundaries,
            nCut: sections.x, n1: sections.y, n2: sections.z,
            names: ['Y', 'Z'], rotation: [0, 90, 0],
            toXYZ: (cut, c1, c2) => [cut, c1, c2],
            idx: (i, s1, s2) => `(${i}, ${s1}, ${s2})`,
          },
          {
            axis: 'y', cutB: yBoundaries, p1B: xBoundaries, p2B: zBoundaries,
            nCut: sections.y, n1: sections.x, n2: sections.z,
            names: ['X', 'Z'], rotation: [90, 0, 0],
            toXYZ: (cut, c1, c2) => [c1, cut, c2],
            idx: (i, s1, s2) => `(${s1}, ${i}, ${s2})`,
          },
          {
            axis: 'z', cutB: zBoundaries, p1B: xBoundaries, p2B: yBoundaries,
            nCut: sections.z, n1: sections.x, n2: sections.y,
            names: ['X', 'Y'], rotation: [0, 0, 0],
            toXYZ: (cut, c1, c2) => [c1, c2, cut],
            idx: (i, s1, s2) => `(${s1}, ${s2}, ${i})`,
          },
        ];

        for (const plan of axisPlans) {
          const AXIS = plan.axis.toUpperCase();
          for (let i = 1; i < plan.nCut; i++) {
            await this.checkCancelled();
            const cutPosition = plan.cutB[i];

            // One slice per cut plane — the expensive full-model
            // rotate+section — shared by every grid cell on the plane
            // (per-cell work is a cheap 2D rectangle clip). Dowels accepted on
            // this plane are collected and subtracted in a single boolean op
            // at the end of the plane, so fitDowel's live-solid probe can NOT
            // see them: same-plane spacing is enforced explicitly instead, by
            // rejecting any candidate within minHoleSep of a dowel already
            // accepted anywhere on this plane (`planeCentres`, all cells).
            // The next plane's probes do see these holes, so cross-plane
            // overlap protection comes from the live solid.
            const sliced = this.sliceCrossSection(manifold, Manifold, CrossSection, cutPosition, plan.axis);
            const planeDowels: any[] = [];
            const planeCentres: Array<{ c1: number; c2: number }> = [];
            try {
              for (let s1 = 0; s1 < plan.n1; s1++) {
                for (let s2 = 0; s2 < plan.n2; s2++) {
                  let holesCreated = 0;
                  let holesAttempted = 0;
                  let rejectedSpacing = 0;
                  let rejectedCutEdge = 0;
                  let rejectedFit = 0;

                  // Both placement modes read the PRISTINE `manifold` (not
                  // `manifoldWithHoles`) so candidates land on the solid
                  // cross-section; fitDowel below validates against the live
                  // drilled solid (holes on earlier planes), and planeCentres
                  // keeps holes on this plane apart.
                  const cellBounds = {
                    min1: plan.p1B[s1], max1: plan.p1B[s1 + 1],
                    min2: plan.p2B[s2], max2: plan.p2B[s2 + 1],
                  };
                  // Cell edges that are real perpendicular cut planes (not the
                  // model's outer boundary, which the embed probe already sees).
                  const cutEdges1 = [s1 > 0 ? cellBounds.min1 : null, s1 + 1 < plan.n1 ? cellBounds.max1 : null];
                  const cutEdges2 = [s2 > 0 ? cellBounds.min2 : null, s2 + 1 < plan.n2 ? cellBounds.max2 : null];
                  const nearCutEdge = (c1: number, c2: number) =>
                    cutEdges1.some(e => e !== null && Math.abs(c1 - e) < cutEdgeClearance) ||
                    cutEdges2.some(e => e !== null && Math.abs(c2 - e) < cutEdgeClearance);

                  // Grid mode anchors its pattern to the exact material bounds at
                  // the cut (from a 2D slice); contour mode reads the slice itself
                  // in contourHolePositions, so it skips this.
                  const geometryBounds = useAdaptiveHoles
                    ? null
                    : this.sliceBoundsInCell(CrossSection, sliced, cellBounds);
                  if (!geometryBounds && !useAdaptiveHoles) {
                    console.log(`  ${AXIS}-axis section ${plan.idx(i, s1, s2)}: No geometry found at cut plane`);
                    await bumpProgress();
                    continue;
                  }
                  if (geometryBounds) {
                    console.log(`  Actual geometry at cut: ${plan.names[0]}[${geometryBounds.min1.toFixed(1)}, ${geometryBounds.max1.toFixed(1)}] ${plan.names[1]}[${geometryBounds.min2.toFixed(1)}, ${geometryBounds.max2.toFixed(1)}]`);
                  }

                  const contour = useAdaptiveHoles
                    ? this.contourHolePositions(CrossSection, sliced, cutPosition, plan.axis, cellBounds, spacing, holeRadius)
                    : null;
                  const candidates = contour ?? this.gridHolePositions(geometryBounds!, spacing, edgeInset, minHoleSep);

                  for (const pos of candidates) {
                    holesAttempted++;
                    const diag = (why: string) => {
                      if (process.env.HOLE_DIAG) {
                        console.error(`HOLEDIAG_REJECT axis=${plan.axis} cut=${cutPosition.toFixed(1)} ${pos.label} c1=${pos.c1.toFixed(1)} c2=${pos.c2.toFixed(1)} — ${why}`);
                      }
                    };
                    // Cheap 2D checks first (no WASM work).
                    if (planeCentres.some(q => Math.hypot(q.c1 - pos.c1, q.c2 - pos.c2) < minHoleSep)) {
                      rejectedSpacing++;
                      diag('too close to another hole on this plane');
                      continue;
                    }
                    if (nearCutEdge(pos.c1, pos.c2)) {
                      rejectedCutEdge++;
                      diag('too close to a perpendicular cut plane');
                      continue;
                    }
                    const position = plan.toXYZ(cutPosition, pos.c1, pos.c2);

                    // Break-through guard. The dowel must keep material on both
                    // sides along the drill axis AND lateral clearance all
                    // around, or it punches out a face. fitDowel drills at the
                    // full requested radius at the deepest depth (full, 2/3,
                    // 1/3) that stays embedded; walls too thin get no hole.
                    // Every manifold op returns a new WASM object, so free the
                    // intermediates (this runs several times per candidate).
                    const place = (rr: number, len: number) => {
                      const cyl = Manifold.cylinder(len, rr, rr, 16);
                      const centred = cyl.translate([0, 0, -len / 2]);
                      cyl.delete();
                      const rotated = centred.rotate(plan.rotation);
                      centred.delete();
                      const placed = rotated.translate(position);
                      rotated.delete();
                      return placed;
                    };
                    const fit = this.fitDowel(manifoldWithHoles, place, { holeRadius, holeDepth });
                    if (fit) {
                      planeDowels.push(place(fit.radius, 2 * fit.depth));
                      planeCentres.push({ c1: pos.c1, c2: pos.c2 });
                      holesCreated++;
                      drilledHoles.push({ axis: plan.axis, position, radius: fit.radius, depth: fit.depth });
                      console.log(`    ✓ ${AXIS}-hole ${plan.idx(i, s1, s2)} ${pos.label} at (${position.map(v => v.toFixed(1)).join(', ')}): ${fit.depth.toFixed(1)}mm/side r=${fit.radius.toFixed(2)}`);
                    } else {
                      rejectedFit++;
                      diag('too thin for a dowel');
                    }
                  }

                  const rejected = [
                    rejectedFit ? `${rejectedFit} too thin` : '',
                    rejectedSpacing ? `${rejectedSpacing} too close to another hole` : '',
                    rejectedCutEdge ? `${rejectedCutEdge} too close to a cut plane` : '',
                  ].filter(Boolean).join(', ');
                  if (holesCreated > 0) {
                    this.log(`  ${AXIS}-axis section ${plan.idx(i, s1, s2)}: ${holesCreated}/${holesAttempted} holes created${rejected ? ` (rejected: ${rejected})` : ''}`);
                  } else if (holesAttempted === 0) {
                    this.log(`  ${AXIS}-axis section ${plan.idx(i, s1, s2)}: No valid holes found (no material wide enough for a ${(2 * holeRadius).toFixed(1)}mm hole on the cut face)`);
                  } else {
                    this.log(`  ${AXIS}-axis section ${plan.idx(i, s1, s2)}: No valid holes found (all ${holesAttempted} candidates rejected: ${rejected})`);
                  }

                  await bumpProgress();
                }
              }
              if (planeDowels.length > 0) {
                const merged = planeDowels.length === 1 ? planeDowels[0] : Manifold.union(planeDowels);
                let newM: any;
                try {
                  newM = manifoldWithHoles.subtract(merged);
                } finally {
                  if (merged !== planeDowels[0]) merged.delete();
                }
                if (manifoldWithHoles !== manifold) manifoldWithHoles.delete();
                manifoldWithHoles = newM;
              }
            } finally {
              sliced.section.delete();
              for (const d of planeDowels) d.delete();
            }
          }
        }

        console.log(`✅ ${useAdaptiveHoles ? 'Adaptive (contour)' : 'Grid'} alignment holes created in original model: ${drilledHoles.length} holes`);
      }

      const parts: Array<{ name: string; path: string; section: [number, number, number] }> = [];

      // Split the model using balanced piece sizes
      for (let x = 0; x < sections.x; x++) {
        await this.checkCancelled();
        for (let y = 0; y < sections.y; y++) {
          for (let z = 0; z < sections.z; z++) {
            const boxMin = [
              xBoundaries[x],
              yBoundaries[y],
              zBoundaries[z]
            ];
            const boxMax = [
              xBoundaries[x + 1],
              yBoundaries[y + 1],
              zBoundaries[z + 1]
            ];

            const boxSize = [
              boxMax[0] - boxMin[0],
              boxMax[1] - boxMin[1],
              boxMax[2] - boxMin[2]
            ];

            console.log(`Creating cutting box ${x},${y},${z}:`, boxMin, 'to', boxMax);

            // Create cutting box manifold
            const unitBox = Manifold.cube([boxSize[0], boxSize[1], boxSize[2]]);
            const cuttingBox = unitBox.translate([boxMin[0], boxMin[1], boxMin[2]]);
            unitBox.delete();

            // Intersect with original (with holes already subtracted if enabled)
            console.log(`Intersecting part ${x + 1}_${y + 1}_${z + 1}...`);
            const partManifold = manifoldWithHoles.intersect(cuttingBox);

            // Clean up cutting box immediately
            cuttingBox.delete();

            if (partManifold.status() === 'NoError' && partManifold.volume() > 0.001) {
              // A single grid cell can intersect a non-convex model in several
              // physically separate places (e.g. two arms of a figurine), which
              // would otherwise be fused into one STL as "floating pieces".
              // Decompose into topologically disconnected components so each
              // printable chunk is its own connected solid, and drop tiny cut
              // artifacts that aren't worth printing.
              const components = partManifold
                .decompose()
                .map((c: any) => ({ c, vol: c.volume() }))
                .sort((a: { vol: number }, b: { vol: number }) => b.vol - a.vol);

              const keep = components.filter((comp: { vol: number }) => comp.vol >= MIN_PART_VOLUME);
              const multi = keep.length > 1;

              if (keep.length === 0) {
                console.log(`⚠ Skipping part ${x + 1}_${y + 1}_${z + 1}: only sub-${MIN_PART_VOLUME}mm³ fragments`);
              }

              let emitted = 0;
              for (const comp of components) {
                if (comp.vol < MIN_PART_VOLUME) {
                  if (comp.vol > 0.001) {
                    console.log(`⚠ Dropping floating fragment in ${x + 1}_${y + 1}_${z + 1} (${comp.vol.toFixed(3)} mm³)`);
                  }
                  continue;
                }

                const stlMesh = this.meshToSTL(comp.c.getMesh());
                if (!stlMesh) continue;

                // Keep the legacy name for clean single-chunk cells; suffix only
                // when a cell legitimately yields multiple separate chunks.
                const suffix = multi ? `_${emitted + 1}` : '';
                const partName = `part_${x + 1}_${y + 1}_${z + 1}${suffix}.stl`;
                const partPath = path.join(options.outputDir, partName);

                await this.writeSTLFile(stlMesh, partPath);

                parts.push({
                  name: partName,
                  path: partPath,
                  section: [x + 1, y + 1, z + 1]
                });

                console.log(`✓ Created part: ${partName} (${stlMesh.vertices.length / 3} vertices, ${comp.vol.toFixed(1)} mm³)`);
                emitted++;
              }

              // Clean up all component manifolds and the cell manifold
              for (const comp of components) comp.c.delete();
              partManifold.delete();
            } else {
              console.log(`⚠ Skipping empty part ${x + 1}_${y + 1}_${z + 1}`);
              // Clean up empty part manifold
              partManifold.delete();
            }
          }
        }
      }

      if (parts.length === 0) {
        return {
          success: false,
          error: 'No valid parts were generated. Model may be too small or outside the cutting bounds.'
        };
      }

      console.log(`✅ Manifold splitting complete! Generated ${parts.length} parts.`);

      return {
        success: true,
        parts,
        total_parts: parts.length,
        sections,
        cutPositions,
        original_dimensions: {
          x: modelSize[0],
          y: modelSize[1],
          z: modelSize[2]
        },
        ...(options.alignmentHoles?.enabled ? { holes: drilledHoles } : {})
      };

    } catch (error) {
      console.error('Manifold splitting error:', error);
      return {
        success: false,
        error: `Manifold processing failed: ${error instanceof Error ? error.message : error}`
      };
    } finally {
      // Clean up main WASM objects (only Manifold objects need .delete())
      try {
        if (manifoldWithHoles && manifoldWithHoles !== manifold) {
          manifoldWithHoles.delete();
        }
        if (manifold) {
          manifold.delete();
        }
      } catch (cleanupError) {
        console.error('Error during WASM cleanup:', cleanupError);
      }
    }
  }
}