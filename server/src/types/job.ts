export interface ProcessingJobData {
  jobId: string;
  fileId: string;
  fileName: string;
  dimensions: {
    x: number;
    y: number;
    z: number;
  };
  balancedCutting?: boolean;
  splitPositions?: { x: number[]; y: number[]; z: number[] };
  alignmentHoles?: {
    enabled: boolean;
    diameter: number;
    depth: number;
    spacing?: 'sparse' | 'normal' | 'dense';
    adaptivePlacement?: boolean;
  };
  _cancelled?: boolean; // Internal flag for job cancellation
}

export interface ProcessingJobResult {
  success: boolean;
  jobId: string;
  parts?: Array<{
    name: string;
    url: string;
    section: [number, number, number];
  }>;
  total_parts?: number;
  sections?: {
    x: number;
    y: number;
    z: number;
  };
  original_dimensions?: {
    x: number;
    y: number;
    z: number;
  };
  // Interior cut planes actually used (offsets from the model's min bound);
  // balanced cutting may slide a cut to avoid a thin sliver part.
  cutPositions?: { x: number[]; y: number[]; z: number[] };
  // Alignment holes actually drilled. Radius always equals the requested
  // diameter/2 (too-thin walls get no hole instead of an undersized one);
  // depth can be shallower than requested on thin parts.
  holes?: Array<{
    axis: 'x' | 'y' | 'z';
    position: [number, number, number];
    radius: number;
    depth: number;
  }>;
  error?: string;
  downloadAllUrl?: string;
}

export interface RepairJobData {
  jobId: string;
  fileId: string;
  fileName: string;
  _cancelled?: boolean;
}

export interface RepairJobResult {
  success: boolean;
  jobId: string;
  repairedFileUrl?: string;
  report?: {
    wasRepaired: boolean;
    originalStatus: string;
    repairedStatus: string;
    originalVertices: number;
    repairedVertices: number;
    originalTriangles: number;
    repairedTriangles: number;
  };
  error?: string;
}

export type JobState = 'waiting' | 'active' | 'completed' | 'failed';

export interface JobStatus {
  id: string;
  state: JobState;
  progress: number;
  progressMessage?: string;
  result?: ProcessingJobResult;
  error?: string;
  createdAt: number;
  processedAt?: number;
  completedAt?: number;
}
