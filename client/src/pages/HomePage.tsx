import { useState, useEffect, useMemo, useRef } from 'react';
import FileUpload from '../components/FileUpload';
import DimensionControls from '../components/DimensionControls';
import STLPreview from '../components/STLPreview';
import ProcessingControls from '../components/ProcessingControls';
import { api } from '../api/client';
import { validateSTLMesh, MeshValidation } from '../utils/meshValidator';
import '../App.css';

interface Dimensions {
  x: number;
  y: number;
  z: number;
}

interface AlignmentHoles {
  enabled: boolean;
  diameter: number;
  depth: number;
  spacing: 'sparse' | 'normal' | 'dense';
  adaptivePlacement: boolean;
}

interface ProcessingState {
  isProcessing: boolean;
  progress: number;
  status: string;
}

interface ProcessingResult {
  success: boolean;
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
  holes?: Array<{
    axis: 'x' | 'y' | 'z';
    position: [number, number, number];
    radius: number;
    depth: number;
  }>;
  // Per-side hole depth submitted with this job (not the live control value).
  requestedHoleDepth?: number;
  // Cut planes the server actually used (mm offsets from the model's min
  // bound), plus the uniform-mode settings they were computed for.
  cutPositions?: { x: number[]; y: number[]; z: number[] };
  cutSettings?: { dimensions: Dimensions; balancedCutting: boolean };
  error?: string;
}

export function HomePage() {
  // Load settings from localStorage with defaults
  const loadSettings = () => {
    try {
      const savedSettings = localStorage.getItem('printsplit-settings');
      if (savedSettings) {
        const parsed = JSON.parse(savedSettings);
        return {
          dimensions: parsed.dimensions || { x: 200, y: 200, z: 200 },
          balancedCutting: parsed.balancedCutting !== undefined ? parsed.balancedCutting : true,
          alignmentHoles: {
            enabled: parsed.alignmentHoles?.enabled || false,
            diameter: parsed.alignmentHoles?.diameter || 1.8,
            depth: parsed.alignmentHoles?.depth || 3,
            spacing: parsed.alignmentHoles?.spacing || 'normal',
            adaptivePlacement: parsed.alignmentHoles?.adaptivePlacement || false
          },
          splitMode: parsed.splitMode || 'uniform',
          splitPositions: parsed.splitPositions || null
        };
      }
    } catch (error) {
      console.warn('Failed to load settings from localStorage:', error);
    }

    // Return defaults if loading fails
    return {
      dimensions: { x: 200, y: 200, z: 200 },
      balancedCutting: true,
      alignmentHoles: { enabled: false, diameter: 1.8, depth: 3, spacing: 'normal', adaptivePlacement: false },
      splitMode: 'uniform' as const,
      splitPositions: null
    };
  };

  const settings = loadSettings();

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [dimensions, setDimensions] = useState<Dimensions>(settings.dimensions);
  const [debouncedDimensions, setDebouncedDimensions] = useState<Dimensions>(settings.dimensions);
  const [balancedCutting, setBalancedCutting] = useState<boolean>(settings.balancedCutting);
  const [alignmentHoles, setAlignmentHoles] = useState<AlignmentHoles>(settings.alignmentHoles);
  const [splitMode, setSplitMode] = useState<'uniform' | 'manual'>(settings.splitMode);
  const [splitPositions, setSplitPositions] = useState<{ x: number[]; y: number[]; z: number[] } | null>(settings.splitPositions);
  const [processing, setProcessing] = useState<ProcessingState>({
    isProcessing: false,
    progress: 0,
    status: 'Ready'
  });
  const [lastResult, setLastResult] = useState<ProcessingResult | null>(null);
  const [currentJobId, setCurrentJobId] = useState<string | null>(null);
  const [meshValidation, setMeshValidation] = useState<MeshValidation | null>(null);
  const [validating, setValidating] = useState(false);

  // Controls the active job-polling loop so it can be cancelled when a new job
  // starts or the component unmounts (prevents stale progress updates).
  const pollAbortRef = useRef<AbortController | null>(null);

  // Cancel any in-flight polling when the component unmounts.
  useEffect(() => {
    return () => pollAbortRef.current?.abort();
  }, []);

  // Save settings to localStorage whenever they change
  const saveSettings = () => {
    try {
      const settingsToSave = {
        dimensions,
        balancedCutting,
        alignmentHoles,
        splitMode,
        splitPositions
      };
      localStorage.setItem('printsplit-settings', JSON.stringify(settingsToSave));
    } catch (error) {
      console.warn('Failed to save settings to localStorage:', error);
    }
  };

  // Debounce dimensions updates for preview (2 second delay)
  useEffect(() => {
    const timeoutId = setTimeout(() => {
      setDebouncedDimensions(dimensions);
    }, 2000);

    return () => clearTimeout(timeoutId);
  }, [dimensions]);

  // Save settings whenever relevant state changes
  useEffect(() => {
    saveSettings();
  }, [dimensions, balancedCutting, alignmentHoles, splitMode, splitPositions]);

  // After a job, draw the preview grid at the cuts the server actually made
  // (it may slide a cut to avoid a sliver part). Only while the uniform-mode
  // controls still match that job; otherwise the preview goes back to the
  // nominal grid for the new settings.
  const actualCuts = useMemo(() => {
    const cs = lastResult?.cutSettings;
    if (!lastResult?.cutPositions || !cs || splitMode !== 'uniform') return null;
    const d = debouncedDimensions;
    const same = cs.balancedCutting === balancedCutting &&
      cs.dimensions.x === d.x && cs.dimensions.y === d.y && cs.dimensions.z === d.z;
    return same ? lastResult.cutPositions : null;
  }, [lastResult, splitMode, debouncedDimensions, balancedCutting]);

  const handleFileSelect = async (file: File) => {
    setSelectedFile(file);
    setMeshValidation(null);
    setLastResult(null);
    // Manual cut positions were placed against the previous model's geometry;
    // carrying them over puts cuts (and alignment holes) at meaningless planes.
    setSplitMode('uniform');
    setSplitPositions(null);
    setValidating(true);
    try {
      const validation = await validateSTLMesh(file);
      setMeshValidation(validation);
    } catch (error) {
      console.warn('Mesh validation failed:', error);
    } finally {
      setValidating(false);
    }
  };

  const handleDimensionChange = (newDimensions: Dimensions) => {
    setDimensions(newDimensions);
    // Changing dimensions resets to uniform mode
    setSplitMode('uniform');
    setSplitPositions(null);
  };

  const handleSplitPositionsChange = (positions: { x: number[]; y: number[]; z: number[] }) => {
    setSplitPositions(positions);
    setSplitMode('manual');
  };

  const handleResetToUniform = () => {
    setSplitMode('uniform');
    setSplitPositions(null);
  };

  const handleDimensionBlur = () => {
    // Immediately update preview when user leaves input field
    setDebouncedDimensions(dimensions);
  };

  const handleBalancedCuttingChange = (enabled: boolean) => {
    setBalancedCutting(enabled);
  };

  const handleAlignmentHolesChange = (settings: AlignmentHoles) => {
    setAlignmentHoles(settings);
  };

  const handleProcess = async () => {
    if (!selectedFile) {
      alert('Please select an STL file');
      return;
    }

    // Cancel any previous polling loop before starting a new job.
    pollAbortRef.current?.abort();
    const abortController = new AbortController();
    pollAbortRef.current = abortController;
    const { signal } = abortController;

    setProcessing({ isProcessing: true, progress: 0, status: 'Uploading file...' });
    setLastResult(null);

    try {
      // Step 1: Upload the file
      setProcessing(prev => ({ ...prev, progress: 10, status: 'Uploading STL file...' }));
      const { fileId, fileName } = await api.uploadFile(selectedFile);

      // Step 2: Start processing
      setProcessing(prev => ({ ...prev, progress: 20, status: 'Starting processing...' }));
      // Snapshot the depth submitted with this job: the controls may change
      // before it completes, and the result must be judged against this value.
      const requestedHoleDepth = alignmentHoles.enabled ? alignmentHoles.depth : undefined;
      // Same for the cut settings: the preview only draws the server's real
      // cuts while the controls still match what this job was run with.
      const cutSettings = splitMode === 'uniform'
        ? { dimensions: { ...dimensions }, balancedCutting }
        : undefined;
      const { jobId } = await api.processSTL({
        fileId,
        fileName,
        dimensions,
        balancedCutting,
        alignmentHoles,
        ...(splitMode === 'manual' && splitPositions ? { splitPositions } : {}),
      });

      // Save jobId for download links
      setCurrentJobId(jobId);

      // Step 3: Wait for job completion with progress updates
      setProcessing(prev => ({ ...prev, progress: 30, status: 'Processing...' }));
      const result = await api.waitForJob(jobId, (progress, status, message) => {
        if (signal.aborted) return;
        // Map progress from 30-100
        const mappedProgress = 30 + (progress * 0.7);
        const displayMessage = message || `Processing: ${status}`;
        setProcessing({ isProcessing: true, progress: mappedProgress, status: displayMessage });
      }, signal);

      // Step 4: Set the result
      if (result) {
        setLastResult({
          success: true,
          parts: result.parts,
          total_parts: result.total_parts,
          sections: result.sections,
          holes: result.holes,
          requestedHoleDepth,
          cutPositions: result.cutPositions,
          cutSettings,
        });

        setProcessing({
          isProcessing: false,
          progress: 100,
          status: `Complete! Created ${result.total_parts} part(s)`
        });
      } else {
        setProcessing({
          isProcessing: false,
          progress: 0,
          status: 'Error: No result returned'
        });
      }
    } catch (error) {
      // A cancelled poll (new job started or unmount) is not a user-facing error.
      if (error instanceof DOMException && error.name === 'AbortError') {
        return;
      }
      console.error('Processing error:', error);
      setProcessing({
        isProcessing: false,
        progress: 0,
        status: `Error: ${error instanceof Error ? error.message : 'Unknown error'}`
      });
    }
  };

  return (
    <div className="app">
      <main className="app-main">
        <div className="left-panel">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
            <h2 style={{ margin: 0, color: '#6b9bd6', fontSize: '1.5rem' }}>PrintSplit</h2>
          </div>
          <FileUpload
            onFileSelect={handleFileSelect}
            selectedFile={selectedFile}
          />

          <DimensionControls
            dimensions={dimensions}
            onChange={handleDimensionChange}
            onBlur={handleDimensionBlur}
            balancedCutting={balancedCutting}
            onBalancedCuttingChange={handleBalancedCuttingChange}
            alignmentHoles={alignmentHoles}
            onAlignmentHolesChange={handleAlignmentHolesChange}
            splitMode={splitMode}
            onResetToUniform={handleResetToUniform}
          />

          <ProcessingControls
            onProcess={handleProcess}
            processing={processing}
            canProcess={!!selectedFile && !processing.isProcessing && !validating}
            lastResult={lastResult}
            jobId={currentJobId || undefined}
            needsRepair={meshValidation ? !meshValidation.isValid : false}
            meshValidation={meshValidation}
          />

          <div style={{ marginTop: 'auto', paddingTop: '20px', borderTop: '1px solid #2d3748', textAlign: 'center' }}>
            <p style={{ fontSize: '0.875rem', color: '#a0aec0', margin: '0' }}>
              Questions or feedback? <a href="mailto:shea@sheasilverman.com" style={{ color: '#6b9bd6', textDecoration: 'none' }}>Email us</a>
            </p>
          </div>
        </div>

        <div className="right-panel">
          <STLPreview
            file={selectedFile}
            dimensions={debouncedDimensions}
            balancedCutting={balancedCutting}
            processingResult={lastResult}
            splitPositions={splitPositions}
            actualCuts={actualCuts}
            onSplitPositionsChange={handleSplitPositionsChange}
          />
        </div>
      </main>
    </div>
  );
}
