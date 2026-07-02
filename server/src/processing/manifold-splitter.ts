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
  private geometryBoundsCache: Map<string, { min1: number; max1: number; min2: number; max2: number } | null> = new Map();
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
   * Check if a hole position would break through the model boundaries
   * Returns true if the hole is safe to place, false if it would break through
   */
  private isHoleSafe(
    position: { y?: number; z?: number; x?: number },
    holeRadius: number,
    actualBounds: { min1: number; max1: number; min2: number; max2: number },
    axis: 'x' | 'y' | 'z'
  ): boolean {
    // Get the two perpendicular coordinates based on the cut axis
    let pos1: number, pos2: number;
    if (axis === 'x') {
      pos1 = position.y!;
      pos2 = position.z!;
    } else if (axis === 'y') {
      pos1 = position.x!;
      pos2 = position.z!;
    } else { // z
      pos1 = position.x!;
      pos2 = position.y!;
    }

    // Check if hole circle fits within bounds (with safety margin)
    const safetyMargin = 0.2; // 0.2mm safety margin
    const minSafeDistance = holeRadius + safetyMargin;

    const distToMin1 = pos1 - actualBounds.min1;
    const distToMax1 = actualBounds.max1 - pos1;
    const distToMin2 = pos2 - actualBounds.min2;
    const distToMax2 = actualBounds.max2 - pos2;

    // All distances must be at least holeRadius + safety margin
    return distToMin1 >= minSafeDistance &&
           distToMax1 >= minSafeDistance &&
           distToMin2 >= minSafeDistance &&
           distToMax2 >= minSafeDistance;
  }

  /**
   * Test if geometry exists at a specific position on the cut plane
   */
  private hasGeometryAtPosition(
    manifold: any,
    Manifold: any,
    cutPosition: number,
    axis: 'x' | 'y' | 'z',
    pos1: number,
    pos2: number,
    sampleSize: number,
    sliceThickness: number
  ): boolean {
    // Create a small test box at this position
    let testBox;
    if (axis === 'x') {
      testBox = Manifold.cube([sliceThickness, sampleSize, sampleSize])
        .translate([cutPosition - sliceThickness/2, pos1, pos2]);
    } else if (axis === 'y') {
      testBox = Manifold.cube([sampleSize, sliceThickness, sampleSize])
        .translate([pos1, cutPosition - sliceThickness/2, pos2]);
    } else { // z
      testBox = Manifold.cube([sampleSize, sampleSize, sliceThickness])
        .translate([pos1, pos2, cutPosition - sliceThickness/2]);
    }

    // Test if this box intersects the model
    const intersection = manifold.intersect(testBox);
    const hasGeometry = intersection.volume() > 0;

    // Clean up
    testBox.delete();
    intersection.delete();

    return hasGeometry;
  }

  /**
   * FAST placement: anchor dowel-hole candidates to the cross-section's
   * bounding box (corners + center, plus edge midpoints and 1/3 points for
   * denser modes). Cheap, but candidates that fall outside a non-rectangular
   * cross-section get rejected downstream, so irregular faces lose most holes.
   * Returns positions in the cut plane's two perpendicular axes (c1, c2).
   */
  private gridHolePositions(
    bounds: { min1: number; max1: number; min2: number; max2: number },
    spacing: 'sparse' | 'normal' | 'dense',
    edgeInset: number
  ): Array<{ c1: number; c2: number; label: string }> {
    const positions: Array<{ c1: number; c2: number; label: string }> = [];
    const width = bounds.max1 - bounds.min1;
    const height = bounds.max2 - bounds.min2;

    if (width < edgeInset * 2 || height < edgeInset * 2) return positions;

    const c1 = (bounds.min1 + bounds.max1) / 2;
    const c2 = (bounds.min2 + bounds.max2) / 2;

    // Always: 4 corners + center (sparse minimum)
    positions.push(
      { c1: bounds.min1 + edgeInset, c2: bounds.min2 + edgeInset, label: 'corner-BL' },
      { c1: bounds.min1 + edgeInset, c2: bounds.max2 - edgeInset, label: 'corner-TL' },
      { c1: bounds.max1 - edgeInset, c2: bounds.min2 + edgeInset, label: 'corner-BR' },
      { c1: bounds.max1 - edgeInset, c2: bounds.max2 - edgeInset, label: 'corner-TR' },
      { c1, c2, label: 'center' }
    );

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
   * Binary search to find the minimum bound where geometry starts
   */
  private binarySearchMin(
    manifold: any,
    Manifold: any,
    cutPosition: number,
    axis: 'x' | 'y' | 'z',
    searchAxis: 1 | 2, // Which axis to search along
    rangeMin: number,
    rangeMax: number,
    otherAxisCenter: number,
    sampleSize: number,
    sliceThickness: number
  ): number {
    let low = rangeMin;
    let high = rangeMax;
    let foundMin = rangeMax;

    while (high - low > sampleSize) {
      const mid = (low + high) / 2;

      const pos1 = searchAxis === 1 ? mid : otherAxisCenter;
      const pos2 = searchAxis === 2 ? mid : otherAxisCenter;

      if (this.hasGeometryAtPosition(manifold, Manifold, cutPosition, axis, pos1, pos2, sampleSize, sliceThickness)) {
        foundMin = mid;
        high = mid; // Search lower half
      } else {
        low = mid; // Search upper half
      }
    }

    return foundMin;
  }

  /**
   * Binary search to find the maximum bound where geometry ends
   */
  private binarySearchMax(
    manifold: any,
    Manifold: any,
    cutPosition: number,
    axis: 'x' | 'y' | 'z',
    searchAxis: 1 | 2,
    rangeMin: number,
    rangeMax: number,
    otherAxisCenter: number,
    sampleSize: number,
    sliceThickness: number
  ): number {
    let low = rangeMin;
    let high = rangeMax;
    let foundMax = rangeMin;

    while (high - low > sampleSize) {
      const mid = (low + high) / 2;

      const pos1 = searchAxis === 1 ? mid : otherAxisCenter;
      const pos2 = searchAxis === 2 ? mid : otherAxisCenter;

      if (this.hasGeometryAtPosition(manifold, Manifold, cutPosition, axis, pos1, pos2, sampleSize, sliceThickness)) {
        foundMax = mid;
        low = mid; // Search upper half
      } else {
        high = mid; // Search lower half
      }
    }

    return foundMax;
  }

  /**
   * Find the actual geometry bounds at a cut plane using binary search (O(log n) instead of O(n²))
   */
  private findGeometryBoundsAtCutPlane(
    manifold: any,
    Manifold: any,
    cutPosition: number,
    axis: 'x' | 'y' | 'z',
    perpAxis1Range: [number, number],
    perpAxis2Range: [number, number]
  ): { min1: number; max1: number; min2: number; max2: number } | null {
    const sampleSize = 2.0; // mm - size of test boxes for sampling
    const sliceThickness = 0.1; // mm - thickness of the slice to test

    const [rangeMin1, rangeMax1] = perpAxis1Range;
    const [rangeMin2, rangeMax2] = perpAxis2Range;

    // First, check if there's any geometry at the center
    let center1 = (rangeMin1 + rangeMax1) / 2;
    let center2 = (rangeMin2 + rangeMax2) / 2;

    if (!this.hasGeometryAtPosition(manifold, Manifold, cutPosition, axis, center1, center2, sampleSize, sliceThickness)) {
      // No geometry at center, do a quick coarse scan to find any geometry
      const coarseSamples = 5;
      const step1 = (rangeMax1 - rangeMin1) / coarseSamples;
      const step2 = (rangeMax2 - rangeMin2) / coarseSamples;

      let foundGeometry = false;
      let foundPos1 = center1;
      let foundPos2 = center2;

      for (let i = 0; i <= coarseSamples && !foundGeometry; i++) {
        for (let j = 0; j <= coarseSamples && !foundGeometry; j++) {
          const testPos1 = rangeMin1 + i * step1;
          const testPos2 = rangeMin2 + j * step2;

          if (this.hasGeometryAtPosition(manifold, Manifold, cutPosition, axis, testPos1, testPos2, sampleSize, sliceThickness)) {
            foundGeometry = true;
            foundPos1 = testPos1;
            foundPos2 = testPos2;
          }
        }
      }

      if (!foundGeometry) {
        return null; // No geometry found at this cut plane
      }

      // Use found position as center for binary search
      center1 = foundPos1;
      center2 = foundPos2;
    }

    // Binary search for bounds in axis 1 direction, using center of axis 2
    const min1 = this.binarySearchMin(manifold, Manifold, cutPosition, axis, 1, rangeMin1, center1, center2, sampleSize, sliceThickness);
    const max1 = this.binarySearchMax(manifold, Manifold, cutPosition, axis, 1, center1, rangeMax1, center2, sampleSize, sliceThickness);

    // Binary search for bounds in axis 2 direction, using center of axis 1
    const min2 = this.binarySearchMin(manifold, Manifold, cutPosition, axis, 2, rangeMin2, center2, center1, sampleSize, sliceThickness);
    const max2 = this.binarySearchMax(manifold, Manifold, cutPosition, axis, 2, center2, rangeMax2, center1, sampleSize, sliceThickness);

    return {
      min1: min1,
      max1: max1 + sampleSize, // Add sample size for coverage
      min2: min2,
      max2: max2 + sampleSize
    };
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
   * CONFIRMED MAPPING (validated against findGeometryBoundsAtCutPlane and the
   * model's true face extents on helmet.stl, all three axes; round-trip OK):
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
   * Contour-driven hole candidates for one cut plane × section. Slices the model
   * at the cut, clips to the section rectangle, erodes by the hole radius so a
   * dowel fits laterally by construction, splits into connected pieces, and
   * Poisson-disk fills each piece at spacing S. Returns face (c1,c2) points.
   *
   * If eroding by holeRadius empties the core (wall thinner than the dowel), the
   * radius is shrunk and retried; the radius actually used is returned so the
   * caller can size the dowel to match.
   */
  private contourHolePositions(
    manifold: any,
    Manifold: any,
    CrossSection: any,
    cutPosition: number,
    axis: 'x' | 'y' | 'z',
    bounds: { min1: number; max1: number; min2: number; max2: number },
    spacing: 'sparse' | 'normal' | 'dense',
    holeRadius: number,
  ): { points: Array<{ c1: number; c2: number; label: string }>; radius: number } {
    const S = spacing === 'sparse' ? 14 : spacing === 'normal' ? 10 : 7;
    const perFaceCap = spacing === 'dense' ? 60 : 40;

    const { section, toFace, toNative } = this.sliceCrossSection(
      manifold, Manifold, CrossSection, cutPosition, axis);

    // Section rectangle in the native frame (mapping is axis-aligned, so map the
    // four corners and take min/max).
    const corners = [
      toNative(bounds.min1, bounds.min2), toNative(bounds.min1, bounds.max2),
      toNative(bounds.max1, bounds.min2), toNative(bounds.max1, bounds.max2),
    ];
    const nminX = Math.min(...corners.map(c => c[0])), nmaxX = Math.max(...corners.map(c => c[0]));
    const nminY = Math.min(...corners.map(c => c[1])), nmaxY = Math.max(...corners.map(c => c[1]));
    const rectW = nmaxX - nminX, rectH = nmaxY - nminY;
    const rect = CrossSection.square([rectW, rectH], false).translate([nminX, nminY]);

    const clipped = section.intersect(rect);
    section.delete();
    rect.delete();

    // Keep dowel centres a buffer away from the cut-face edges so a dowel can't
    // cut through a nearby surface as the wall curves over its depth. Erode by
    // (radius + buffer); if that leaves no core (thin wall), fall back to a
    // smaller buffer, then none, then a smaller dowel — so thin walls still get a
    // (necessarily closer) dowel rather than none.
    const edgeBuffer = 1.5;
    const floor = holeRadius * 0.45;
    const attempts = [
      { r: holeRadius, b: edgeBuffer },
      { r: holeRadius, b: edgeBuffer * 0.5 },
      { r: holeRadius, b: 0 },
      { r: holeRadius * 0.7, b: 0 },
      { r: floor, b: 0 },
    ];
    // Attempts are ordered most-conservative first (full radius + full edge
    // buffer). Don't greedily take the first that leaves ANY area: on a thin
    // shell the full buffer erodes the section down to a sliver while a gentler
    // erosion keeps a large usable region. Compare every attempt and pick the
    // most-buffered one that still retains a healthy share of the material the
    // gentlest erosion preserves — so thick walls keep the full safety buffer
    // and thin walls fall back automatically instead of starving placement.
    const eroded = attempts.map(a => {
      const c = clipped.offset(-(a.r + a.b), 'Round').simplify();
      return { r: a.r, c, area: c.area() };
    });
    clipped.delete();
    const bestArea = Math.max(...eroded.map(e => e.area));
    let radius = holeRadius;
    let core: any = null;
    if (bestArea > 1e-6) {
      const target = bestArea * 0.5;
      const pick = eroded.find(e => e.area >= target) ?? eroded.find(e => e.area > 1e-6)!;
      core = pick.c;
      radius = pick.r;
    }
    for (const e of eroded) { if (e.c !== core) e.c.delete(); }

    if (!core) {
      if (process.env.HOLE_DIAG) {
        console.error(`HOLEDIAG_THINWALL axis=${axis} cut=${cutPosition.toFixed(1)} — wall thinner than dowel, skipped`);
      }
      return { points: [], radius };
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
      console.error(`HOLEDIAG_FACE axis=${axis} cut=${cutPosition.toFixed(1)} span1=${(bounds.max1 - bounds.min1).toFixed(1)} span2=${(bounds.max2 - bounds.min2).toFixed(1)} S=${S} candidates=${points.length} radius=${radius.toFixed(2)}`);
      points.forEach((p, i) => console.error(`HOLEDIAG_CAND axis=${axis} cut=${cutPosition.toFixed(1)} idx=${i} c1=${p.c1.toFixed(1)} c2=${p.c2.toFixed(1)}`));
    }
    return { points, radius };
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

  async splitSTL(options: ProcessingOptions): Promise<ProcessingResult> {
    // Store progress + cancellation callbacks and clear cache
    this.onProgress = options.onProgress;
    this.shouldCancel = options.shouldCancel;
    this.geometryBoundsCache.clear();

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
        // Positions are offsets from the model's min bound (in mm), convert to absolute coordinates
        const sortedX = [...options.splitPositions.x].sort((a, b) => a - b);
        const sortedY = [...options.splitPositions.y].sort((a, b) => a - b);
        const sortedZ = [...options.splitPositions.z].sort((a, b) => a - b);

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

      // Create alignment holes BEFORE cutting if enabled
      manifoldWithHoles = manifold; // Start with reference to original

      if (options.alignmentHoles?.enabled) {
        this.log('Creating alignment holes before cutting...');
        const holeRadius = (options.alignmentHoles.diameter || 1.8) / 2;
        const holeDepth = options.alignmentHoles.depth || 3;
        // Break-through guard: a dowel must leave at least this much wall beyond its
        // tip on each side, and a probe extending that far must be this embedded in
        // the pristine mesh, or the dowel would punch out of a too-thin part.
        const dowelMargin = 0.7;
        const embedThreshold = 0.96;
        // Lateral clearance: probe a cylinder this much FATTER than the dowel.
        // A dowel drilled along the cut axis sits in a curved wall; as the wall
        // curves over the dowel's length the dowel can poke out through the wall
        // FACE even when it is fully embedded along the axis (the poked sliver is
        // a tiny volume fraction the thin axial probe misses). Requiring a fatter
        // probe to stay embedded enforces real solid material all around the
        // dowel over its whole length, catching this lateral break-out directly.
        const lateralMargin = 0.5;
        const radiusFloor = holeRadius * 0.45;
        // For one candidate point, pick the LARGEST dowel radius (down to a floor)
        // and deepest depth whose lateral-clearance probe (radius + lateralMargin)
        // stays embedded in the pristine mesh. Thick walls keep the full-size
        // dowel; thin/angled walls (e.g. a helmet brim) fall back to a smaller
        // alignment hole instead of getting NONE — without ever breaking out,
        // since the clearance margin is preserved at every radius. `place(r, len)`
        // builds a cylinder oriented along the drill axis, centred on the cut
        // point, so the same closure makes both the probe and the final dowel.
        const fitDowel = (
          sectionRadius: number,
          place: (r: number, len: number) => any,
        ): { radius: number; depth: number } | null => {
          const radii = [sectionRadius, sectionRadius * 0.78, sectionRadius * 0.55, radiusFloor]
            .filter((r, i, a) => r > 1e-3 && r <= sectionRadius && a.indexOf(r) === i);
          const depths = [holeDepth, holeDepth * (2 / 3), holeDepth / 3];
          // Cheap hopeless-check: the smallest, shallowest dowel is the easiest to
          // embed, so if even it pokes out, nothing larger fits — skip the rest.
          // (A fatter or longer probe can only embed the same or less.)
          {
            const probe = place(radii[radii.length - 1] + lateralMargin, 2 * (depths[depths.length - 1] + dowelMargin));
            const inside = probe.intersect(manifold);
            const ok = inside.volume() / probe.volume() >= embedThreshold;
            inside.delete();
            probe.delete();
            if (!ok) return null;
          }
          for (const r of radii) {
            for (const d of depths) {
              const probe = place(r + lateralMargin, 2 * (d + dowelMargin));
              const inside = probe.intersect(manifold);
              const embedded = inside.volume() / probe.volume();
              inside.delete();
              probe.delete();
              if (embedded >= embedThreshold) return { radius: r, depth: d };
            }
          }
          return null;
        };
        const spacing = options.alignmentHoles.spacing || 'normal';
        // Intensive material-following placement vs. the fast bounding-box grid.
        const useAdaptiveHoles = options.alignmentHoles.adaptivePlacement === true;

        // Strategic hole placement: corners + center + midpoints (grid mode)
        const edgeInset = holeRadius * 2.5; // Distance from edges for hole placement
        const spacingDesc = spacing === 'sparse' ? 'corners + center' :
                           spacing === 'normal' ? 'corners + center + midpoints' :
                           'corners + center + midpoints + 1/3 points';
        this.log(`Strategic hole placement (${spacing}): ${spacingDesc}`);
        this.log(`Break-through guard: ≥${holeDepth}mm/side + ${dowelMargin}mm wall, probe embed ≥${embedThreshold * 100}%`);

        // Calculate total cuts for progress tracking
        const totalCuts = (sections.x - 1) * sections.y * sections.z +
                           (sections.y - 1) * sections.x * sections.z +
                           (sections.z - 1) * sections.x * sections.y;
        let completedCuts = 0;

        await this.reportProgress(35, `Creating alignment holes (0/${totalCuts} cuts)`);

        // For each cut plane, create holes for each section in perpendicular axes
        // X-axis cuts (creates YZ plane cuts)
        for (let i = 1; i < sections.x; i++) {
          await this.checkCancelled();
          const cutPosition = xBoundaries[i];

          // Create holes for each Y and Z section
          for (let y = 0; y < sections.y; y++) {
            for (let z = 0; z < sections.z; z++) {
              let holesCreated = 0;
              let holesAttempted = 0;

              // Section bounds for this cut (grid cell boundaries)
              const yMin = yBoundaries[y];
              const yMax = yBoundaries[y + 1];
              const zMin = zBoundaries[z];
              const zMax = zBoundaries[z + 1];

              // Find actual geometry bounds at this cut plane within this section
              console.log(`  Finding geometry bounds for X-cut ${i} section (${y}, ${z})...`);
              const geometryBounds = this.findGeometryBoundsAtCutPlane(
                manifoldWithHoles,
                Manifold,
                cutPosition,
                'x',
                [yMin, yMax],
                [zMin, zMax]
              );

              // Grid mode needs material bounds; contour mode does not (it reads the
              // slice directly), so only grid mode skips an empty section here.
              if (!geometryBounds && !useAdaptiveHoles) {
                console.log(`  X-axis section (${i}, ${y}, ${z}): No geometry found at cut plane`);
                continue;
              }

              // Geometry bounds for grid mode; contour mode falls back to the cell
              // bounds since findGeometryBoundsAtCutPlane is unreliable on hollow shells.
              const actualYMin = geometryBounds?.min1 ?? yMin;
              const actualYMax = geometryBounds?.max1 ?? yMax;
              const actualZMin = geometryBounds?.min2 ?? zMin;
              const actualZMax = geometryBounds?.max2 ?? zMax;

              console.log(`  Actual geometry at cut: Y[${actualYMin.toFixed(1)}, ${actualYMax.toFixed(1)}] Z[${actualZMin.toFixed(1)}, ${actualZMax.toFixed(1)}]`);

              // Generate hole positions (fast bbox grid or contour-driven placement).
              // Contour sampling reads the PRISTINE `manifold` (not `manifoldWithHoles`)
              // so candidates land on the solid cross-section; the depth loop below
              // re-validates against the live `manifoldWithHoles`.
              const holeBounds = { min1: actualYMin, max1: actualYMax, min2: actualZMin, max2: actualZMax };
              // Contour mode clips to the full grid CELL (this part's region), not the
              // geometry-bounds estimate: findGeometryBoundsAtCutPlane under-reports a
              // hollow shell's cross-section to a tiny box, which would clip away almost
              // the entire seam. The slice supplies the real material within the cell.
              const cellBounds = { min1: yMin, max1: yMax, min2: zMin, max2: zMax };
              const contour = useAdaptiveHoles
                ? this.contourHolePositions(manifold, Manifold, CrossSection, cutPosition, 'x', cellBounds, spacing, holeRadius)
                : null;
              const sectionRadius = contour ? contour.radius : holeRadius;
              const strategicPositions = (contour
                ? contour.points
                : this.gridHolePositions(holeBounds, spacing, edgeInset)
              ).map(p => ({ y: p.c1, z: p.c2, label: p.label }));

              // Test each strategic position
              for (const pos of strategicPositions) {
                holesAttempted++;

                const gridY = pos.y;
                const gridZ = pos.z;

                // Check if hole would break through model boundaries
                const actualBounds = { min1: actualYMin, max1: actualYMax, min2: actualZMin, max2: actualZMax };
                if (!useAdaptiveHoles && !this.isHoleSafe({ y: gridY, z: gridZ }, holeRadius, actualBounds, 'x')) {
                  console.log(`    ✗ X-hole (${i},${y},${z}) ${pos.label}: Skipped (would break through model boundary)`);
                  continue;
                }

                // Break-through guard + adaptive size. The dowel must keep
                // material on both sides along the drill axis AND lateral
                // clearance all around, or it punches out a face. fitDowel picks
                // the largest radius/deepest depth that stays embedded; thin
                // walls take a smaller hole rather than none. See helper above.
                const placeX = (rr: number, len: number) =>
                  Manifold.cylinder(len, rr, rr, 16)
                    .translate([0, 0, -len / 2])
                    .rotate([0, 90, 0])
                    .translate([cutPosition, gridY, gridZ]);
                const fit = fitDowel(sectionRadius, placeX);
                if (fit) {
                  const dowel = placeX(fit.radius, 2 * fit.depth);
                  const newM = manifoldWithHoles.subtract(dowel);
                  if (manifoldWithHoles !== manifold) manifoldWithHoles.delete();
                  manifoldWithHoles = newM;
                  dowel.delete();
                  holesCreated++;
                  console.log(`    ✓ X-hole (${i},${y},${z}) ${pos.label} at (${cutPosition.toFixed(1)}, ${gridY.toFixed(1)}, ${gridZ.toFixed(1)}): ${fit.depth.toFixed(1)}mm/side r=${fit.radius.toFixed(2)}`);
                } else if (process.env.HOLE_DIAG) {
                  console.error(`HOLEDIAG_REJECT axis=x cut=${cutPosition.toFixed(1)} ${pos.label} c1=${gridY.toFixed(1)} c2=${gridZ.toFixed(1)} — too thin for a dowel`);
                }
              }

              if (holesCreated > 0) {
                this.log(`  X-axis section (${i}, ${y}, ${z}): ${holesCreated}/${holesAttempted} holes created`);
              } else {
                this.log(`  X-axis section (${i}, ${y}, ${z}): No valid holes found (no geometry on cut plane)`);
              }

              // Update progress after each section
              completedCuts++;
              const holeProgress = 35 + (completedCuts / totalCuts) * 35; // 35-70%
              await this.reportProgress(holeProgress, `Creating alignment holes: ${completedCuts}/${totalCuts} cuts`);
            }
          }
        }

        // Y-axis cuts (creates XZ plane cuts)
        for (let i = 1; i < sections.y; i++) {
          await this.checkCancelled();
          const cutPosition = yBoundaries[i];

          // Create holes for each X and Z section
          for (let x = 0; x < sections.x; x++) {
            for (let z = 0; z < sections.z; z++) {
              let holesCreated = 0;
              let holesAttempted = 0;

              // Section bounds for this cut (grid cell boundaries)
              const xMin = xBoundaries[x];
              const xMax = xBoundaries[x + 1];
              const zMin = zBoundaries[z];
              const zMax = zBoundaries[z + 1];

              // Find actual geometry bounds at this cut plane within this section
              console.log(`  Finding geometry bounds for Y-cut ${i} section (${x}, ${z})...`);
              const geometryBounds = this.findGeometryBoundsAtCutPlane(
                manifoldWithHoles,
                Manifold,
                cutPosition,
                'y',
                [xMin, xMax],
                [zMin, zMax]
              );

              // Grid mode needs material bounds; contour mode does not (it reads the
              // slice directly), so only grid mode skips an empty section here.
              if (!geometryBounds && !useAdaptiveHoles) {
                console.log(`  Y-axis section (${x}, ${i}, ${z}): No geometry found at cut plane`);
                continue;
              }

              // Geometry bounds for grid mode; contour mode falls back to cell bounds.
              const actualXMin = geometryBounds?.min1 ?? xMin;
              const actualXMax = geometryBounds?.max1 ?? xMax;
              const actualZMin = geometryBounds?.min2 ?? zMin;
              const actualZMax = geometryBounds?.max2 ?? zMax;

              console.log(`  Actual geometry at cut: X[${actualXMin.toFixed(1)}, ${actualXMax.toFixed(1)}] Z[${actualZMin.toFixed(1)}, ${actualZMax.toFixed(1)}]`);

              // Generate hole positions (fast bbox grid or contour-driven placement).
              // Contour sampling reads the PRISTINE `manifold` (not `manifoldWithHoles`)
              // so candidates land on the solid cross-section; the depth loop below
              // re-validates against the live `manifoldWithHoles`.
              const holeBounds = { min1: actualXMin, max1: actualXMax, min2: actualZMin, max2: actualZMax };
              // Clip contour to the full grid CELL, not the under-reported geometry box
              // (see X-loop note above).
              const cellBounds = { min1: xMin, max1: xMax, min2: zMin, max2: zMax };
              const contour = useAdaptiveHoles
                ? this.contourHolePositions(manifold, Manifold, CrossSection, cutPosition, 'y', cellBounds, spacing, holeRadius)
                : null;
              const sectionRadius = contour ? contour.radius : holeRadius;
              const strategicPositions = (contour
                ? contour.points
                : this.gridHolePositions(holeBounds, spacing, edgeInset)
              ).map(p => ({ x: p.c1, z: p.c2, label: p.label }));

              // Test each strategic position
              for (const pos of strategicPositions) {
                holesAttempted++;

                const gridX = pos.x;
                const gridZ = pos.z;

                // Check if hole would break through model boundaries
                const actualBounds = { min1: actualXMin, max1: actualXMax, min2: actualZMin, max2: actualZMax };
                if (!useAdaptiveHoles && !this.isHoleSafe({ x: gridX, z: gridZ }, holeRadius, actualBounds, 'y')) {
                  console.log(`    ✗ Y-hole (${x},${i},${z}) ${pos.label}: Skipped (would break through model boundary)`);
                  continue;
                }

                // Break-through guard + adaptive size (see X-loop note).
                const placeY = (rr: number, len: number) =>
                  Manifold.cylinder(len, rr, rr, 16)
                    .translate([0, 0, -len / 2])
                    .rotate([90, 0, 0])
                    .translate([gridX, cutPosition, gridZ]);
                const fit = fitDowel(sectionRadius, placeY);
                if (fit) {
                  const dowel = placeY(fit.radius, 2 * fit.depth);
                  const newM = manifoldWithHoles.subtract(dowel);
                  if (manifoldWithHoles !== manifold) manifoldWithHoles.delete();
                  manifoldWithHoles = newM;
                  dowel.delete();
                  holesCreated++;
                  console.log(`    ✓ Y-hole (${x},${i},${z}) ${pos.label} at (${gridX.toFixed(1)}, ${cutPosition.toFixed(1)}, ${gridZ.toFixed(1)}): ${fit.depth.toFixed(1)}mm/side r=${fit.radius.toFixed(2)}`);
                } else if (process.env.HOLE_DIAG) {
                  console.error(`HOLEDIAG_REJECT axis=y cut=${cutPosition.toFixed(1)} ${pos.label} c1=${gridX.toFixed(1)} c2=${gridZ.toFixed(1)} — too thin for a dowel`);
                }
              }

              if (holesCreated > 0) {
                this.log(`  Y-axis section (${x}, ${i}, ${z}): ${holesCreated}/${holesAttempted} holes created`);
              } else {
                this.log(`  Y-axis section (${x}, ${i}, ${z}): No valid holes found (no geometry on cut plane)`);
              }

              // Update progress after each section
              completedCuts++;
              const holeProgress = 35 + (completedCuts / totalCuts) * 35; // 35-70%
              await this.reportProgress(holeProgress, `Creating alignment holes: ${completedCuts}/${totalCuts} cuts`);
            }
          }
        }

        // Z-axis cuts (creates XY plane cuts)
        for (let i = 1; i < sections.z; i++) {
          await this.checkCancelled();
          const cutPosition = zBoundaries[i];

          // Create holes for each X and Y section
          for (let x = 0; x < sections.x; x++) {
            for (let y = 0; y < sections.y; y++) {
              let holesCreated = 0;
              let holesAttempted = 0;

              // Section bounds for this cut (grid cell boundaries)
              const xMin = xBoundaries[x];
              const xMax = xBoundaries[x + 1];
              const yMin = yBoundaries[y];
              const yMax = yBoundaries[y + 1];

              // Find actual geometry bounds at this cut plane within this section
              console.log(`  Finding geometry bounds for Z-cut ${i} section (${x}, ${y})...`);
              const geometryBounds = this.findGeometryBoundsAtCutPlane(
                manifoldWithHoles,
                Manifold,
                cutPosition,
                'z',
                [xMin, xMax],
                [yMin, yMax]
              );

              // Grid mode needs material bounds; contour mode does not (it reads the
              // slice directly), so only grid mode skips an empty section here.
              if (!geometryBounds && !useAdaptiveHoles) {
                console.log(`  Z-axis section (${x}, ${y}, ${i}): No geometry found at cut plane`);
                continue;
              }

              // Geometry bounds for grid mode; contour mode falls back to cell bounds.
              const actualXMin = geometryBounds?.min1 ?? xMin;
              const actualXMax = geometryBounds?.max1 ?? xMax;
              const actualYMin = geometryBounds?.min2 ?? yMin;
              const actualYMax = geometryBounds?.max2 ?? yMax;

              console.log(`  Actual geometry at cut: X[${actualXMin.toFixed(1)}, ${actualXMax.toFixed(1)}] Y[${actualYMin.toFixed(1)}, ${actualYMax.toFixed(1)}]`);

              // Generate hole positions (fast bbox grid or contour-driven placement).
              // Contour sampling reads the PRISTINE `manifold` (not `manifoldWithHoles`)
              // so candidates land on the solid cross-section; the depth loop below
              // re-validates against the live `manifoldWithHoles`.
              const holeBounds = { min1: actualXMin, max1: actualXMax, min2: actualYMin, max2: actualYMax };
              // Clip contour to the full grid CELL, not the under-reported geometry box
              // (see X-loop note above).
              const cellBounds = { min1: xMin, max1: xMax, min2: yMin, max2: yMax };
              const contour = useAdaptiveHoles
                ? this.contourHolePositions(manifold, Manifold, CrossSection, cutPosition, 'z', cellBounds, spacing, holeRadius)
                : null;
              const sectionRadius = contour ? contour.radius : holeRadius;
              const strategicPositions = (contour
                ? contour.points
                : this.gridHolePositions(holeBounds, spacing, edgeInset)
              ).map(p => ({ x: p.c1, y: p.c2, label: p.label }));

              // Test each strategic position
              for (const pos of strategicPositions) {
                holesAttempted++;

                const gridX = pos.x;
                const gridY = pos.y;

                // Check if hole would break through model boundaries
                const actualBounds = { min1: actualXMin, max1: actualXMax, min2: actualYMin, max2: actualYMax };
                if (!useAdaptiveHoles && !this.isHoleSafe({ x: gridX, y: gridY }, holeRadius, actualBounds, 'z')) {
                  console.log(`    ✗ Z-hole (${x},${y},${i}) ${pos.label}: Skipped (would break through model boundary)`);
                  continue;
                }

                // Break-through guard + adaptive size (see X-loop note).
                const placeZ = (rr: number, len: number) =>
                  Manifold.cylinder(len, rr, rr, 16)
                    .translate([0, 0, -len / 2])
                    .translate([gridX, gridY, cutPosition]);
                const fit = fitDowel(sectionRadius, placeZ);
                if (fit) {
                  const dowel = placeZ(fit.radius, 2 * fit.depth);
                  const newM = manifoldWithHoles.subtract(dowel);
                  if (manifoldWithHoles !== manifold) manifoldWithHoles.delete();
                  manifoldWithHoles = newM;
                  dowel.delete();
                  holesCreated++;
                  console.log(`    ✓ Z-hole (${x},${y},${i}) ${pos.label} at (${gridX.toFixed(1)}, ${gridY.toFixed(1)}, ${cutPosition.toFixed(1)}): ${fit.depth.toFixed(1)}mm/side r=${fit.radius.toFixed(2)}`);
                } else if (process.env.HOLE_DIAG) {
                  console.error(`HOLEDIAG_REJECT axis=z cut=${cutPosition.toFixed(1)} ${pos.label} c1=${gridX.toFixed(1)} c2=${gridY.toFixed(1)} — too thin for a dowel`);
                }
              }

              if (holesCreated > 0) {
                this.log(`  Z-axis section (${x}, ${y}, ${i}): ${holesCreated}/${holesAttempted} holes created`);
              } else {
                this.log(`  Z-axis section (${x}, ${y}, ${i}): No valid holes found (no geometry on cut plane)`);
              }

              // Update progress after each section
              completedCuts++;
              const holeProgress = 35 + (completedCuts / totalCuts) * 35; // 35-70%
              await this.reportProgress(holeProgress, `Creating alignment holes: ${completedCuts}/${totalCuts} cuts`);
            }
          }
        }

        console.log('✅ Adaptive alignment holes created in original model');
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
            const cuttingBox = Manifold.cube([boxSize[0], boxSize[1], boxSize[2]])
              .translate([boxMin[0], boxMin[1], boxMin[2]]);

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
        original_dimensions: {
          x: modelSize[0],
          y: modelSize[1],
          z: modelSize[2]
        }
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