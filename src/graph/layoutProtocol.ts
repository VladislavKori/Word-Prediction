export type LayoutRequest = {
  nodeCount: number;
  edgeCount: number;
  edgeSources: Uint32Array;
  edgeTargets: Uint32Array;
};

export type LayoutResponse =
  | {
      type: 'progress';
      progress: number;
    }
  | {
      type: 'done';
      positions: Float32Array;
    };
