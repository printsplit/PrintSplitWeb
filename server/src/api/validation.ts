/**
 * Shared request-input validation helpers.
 *
 * Object keys in MinIO are built from client-supplied values, so these guard
 * against path traversal and malformed data reaching the worker.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A bare job id is a UUID (generated server-side). */
export function isValidJobId(id: unknown): id is string {
  return typeof id === 'string' && UUID_RE.test(id);
}

/**
 * A fileId is the upload object key: `<uuid>/<filename>.stl`.
 * The single `[^/]+` segment forbids extra slashes (and therefore `../`).
 */
export function isValidFileId(id: unknown): id is string {
  return (
    typeof id === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[^/]+\.stl$/i.test(id)
  );
}

/** A download part name: a single safe filename, no path separators. */
export function isValidPartName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('..')
  );
}

/** A piece dimension must be a finite, positive number. */
export function isValidDimension(value: unknown): value is number {
  return typeof value === 'number' && isFinite(value) && value > 0;
}

/**
 * Alignment-hole limits. These mirror the client's input bounds in
 * client/src/components/DimensionControls.tsx (diameter min 1 / max 5,
 * depth min 1 / max 10) — keep the two in sync. Out-of-range values are
 * rejected rather than clamped: silently drilling a different hole size than
 * requested would produce parts the user's dowels don't fit.
 */
export const ALIGNMENT_HOLE_LIMITS = {
  diameter: { min: 1, max: 5 },
  depth: { min: 1, max: 10 },
} as const;

const HOLE_SPACINGS = ['sparse', 'normal', 'dense'];

function isFiniteNumberInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && isFinite(value) && value >= min && value <= max;
}

/**
 * Validate the optional `alignmentHoles` option of POST /api/process.
 * Returns an error message, or null when the value is acceptable.
 *
 * Omitted (undefined/null) is fine — the route substitutes disabled defaults.
 * When `enabled` is false the remaining fields are never used by the worker,
 * so they are not range-checked (the client always sends its current values,
 * even when holes are switched off).
 */
export function validateAlignmentHoles(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    return 'alignmentHoles must be an object';
  }
  const holes = value as Record<string, unknown>;

  if (typeof holes.enabled !== 'boolean') {
    return 'alignmentHoles.enabled must be a boolean';
  }
  if (!holes.enabled) return null;

  const { diameter, depth } = ALIGNMENT_HOLE_LIMITS;
  if (!isFiniteNumberInRange(holes.diameter, diameter.min, diameter.max)) {
    return `alignmentHoles.diameter must be a number between ${diameter.min} and ${diameter.max} mm`;
  }
  if (!isFiniteNumberInRange(holes.depth, depth.min, depth.max)) {
    return `alignmentHoles.depth must be a number between ${depth.min} and ${depth.max} mm`;
  }
  // spacing is optional in ProcessingJobData; the worker defaults it to 'normal'.
  if (holes.spacing !== undefined && !HOLE_SPACINGS.includes(holes.spacing as string)) {
    return `alignmentHoles.spacing must be one of: ${HOLE_SPACINGS.join(', ')}`;
  }
  if (holes.adaptivePlacement !== undefined && typeof holes.adaptivePlacement !== 'boolean') {
    return 'alignmentHoles.adaptivePlacement must be a boolean';
  }
  return null;
}
