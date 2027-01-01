import type { MarkovModel, ModelEdge } from '../model';
import type { LayoutRequest, LayoutResponse } from './layoutProtocol';
import { SpatialGrid } from './SpatialGrid';

const TAU = Math.PI * 2;
const LABEL_FONT = '12px "Google Sans", sans-serif';
const PROBABILITY_FONT = '11px "Google Sans", sans-serif';
const OUTGOING_COLOR = '#2563eb';
const INCOMING_COLOR = '#d97706';
const LABEL_POOL_SIZE = 200;
const MAX_HIGHLIGHT_OUTGOING = 32;
const MAX_HIGHLIGHT_INCOMING = 24;

type HighlightEdge = {
  source: number;
  target: number;
  probability: number;
};

type CachedLabel = {
  text: string;
  width: number;
};

type LabelRect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

type PointerPoint = {
  x: number;
  y: number;
};

type DragState = {
  id: number;
  startX: number;
  startY: number;
  cameraX: number;
  cameraY: number;
  moved: boolean;
};

type PinchState = {
  distance: number;
  midX: number;
  midY: number;
};

type FitResult = {
  scale: number;
  centerX: number;
  centerY: number;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function formatProbability(probability: number): string {
  const percent = probability * 100;
  return percent >= 10 ? `${Math.round(percent)}%` : `${percent.toFixed(1)}%`;
}

function formatEdgeWeight(probability: number): string {
  return probability >= 0.01 ? probability.toFixed(2) : probability.toFixed(3);
}

export class GraphView {
  private readonly stage: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly tooltip: HTMLElement;
  private readonly status: HTMLElement;
  private readonly ctx: CanvasRenderingContext2D;

  private model: MarkovModel | null = null;
  private worker: Worker | null = null;
  private workerVersion = 0;

  private positions: Float32Array | null = null;
  private grid: SpatialGrid | null = null;
  private screenX = new Float32Array(0);
  private screenY = new Float32Array(0);
  private sortedByDegree: number[] = [];
  private visibleScratch: number[] = [];

  private width = 0;
  private height = 0;
  private devicePixelRatio = 1;

  private cameraX = 0;
  private cameraY = 0;
  private scale = 1;
  private fitScale = 1;
  private minScale = 0.1;
  private maxScale = 10;
  private cameraTouched = false;

  private selected = -1;
  private hovered = -1;
  private topOutgoing: ModelEdge[] = [];
  private highlightOutgoing: HighlightEdge[] = [];
  private highlightIncoming: HighlightEdge[] = [];

  private frame = 0;
  private pageVisible = true;
  private resizeObserver: ResizeObserver | null = null;
  private intersectionObserver: IntersectionObserver | null = null;

  private readonly pointers = new Map<number, PointerPoint>();
  private drag: DragState | null = null;
  private pinch: PinchState | null = null;

  private readonly labelCache = new Map<string, CachedLabel>();
  private readonly labelPool: LabelRect[] = Array.from({ length: LABEL_POOL_SIZE }, () => ({
    x: 0,
    y: 0,
    width: 0,
    height: 0,
  }));
  private labelPoolCount = 0;

  constructor(stage: HTMLElement, canvas: HTMLCanvasElement, tooltip: HTMLElement, status: HTMLElement) {
    this.stage = stage;
    this.canvas = canvas;
    this.tooltip = tooltip;
    this.status = status;

    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Canvas 2D context is not available');
    }
    this.ctx = context;

    this.measure();

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(canvas);

    this.intersectionObserver = new IntersectionObserver(
      (entries) => {
        this.pageVisible = entries[0]?.isIntersecting ?? true;
        if (this.pageVisible) this.requestRender();
      },
      { rootMargin: '120px' },
    );
    this.intersectionObserver.observe(canvas);

    canvas.addEventListener('pointerdown', this.handlePointerDown);
    canvas.addEventListener('pointermove', this.handlePointerMove);
    canvas.addEventListener('pointerup', this.handlePointerUp);
    canvas.addEventListener('pointercancel', this.handlePointerCancel);
    canvas.addEventListener('pointerleave', this.handlePointerLeave);
    canvas.addEventListener('wheel', this.handleWheel, { passive: false });

    if ('fonts' in document) {
      void document.fonts.ready.then(() => {
        this.labelCache.clear();
        this.requestRender();
      });
    }
  }

  setModel(model: MarkovModel): void {
    this.cancelWorker();

    this.model = model;
    this.positions = null;
    this.grid = null;
    this.selected = -1;
    this.hovered = -1;
    this.topOutgoing = [];
    this.highlightOutgoing = [];
    this.highlightIncoming = [];
    this.cameraTouched = false;
    this.labelCache.clear();
    this.hideTooltip();

    const nodeCount = model.words.length;
    this.screenX = new Float32Array(nodeCount);
    this.screenY = new Float32Array(nodeCount);
    this.visibleScratch = [];

    this.sortedByDegree = Array.from({ length: nodeCount }, (_, index) => index).sort((a, b) => {
      const degreeA = model.getOutgoingCount(a) + model.getIncomingCount(a);
      const degreeB = model.getOutgoingCount(b) + model.getIncomingCount(b);
      return degreeB - degreeA || a - b;
    });

    this.clearCanvas();

    if (nodeCount === 0) {
      this.setMessage('В модели нет слов');
      this.requestRender();
      return;
    }

    this.setMessage('Раскладка графа…');

    const version = ++this.workerVersion;
    const worker = new Worker(new URL('./layout.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker = worker;

    worker.onmessage = (event: MessageEvent<LayoutResponse>) => {
      if (version !== this.workerVersion) return;

      const response = event.data;
      if (response.type === 'progress') {
        this.setMessage(`Раскладка графа… ${Math.round(response.progress * 100)}%`);
        return;
      }

      this.positions = response.positions;
      this.buildSpatialIndex();
      this.worker?.terminate();
      this.worker = null;
      this.setMessage('');
      this.fitCamera(false);
      this.requestRender();
    };

    worker.onerror = (event) => {
      if (version !== this.workerVersion) return;
      console.error('Не удалось рассчитать раскладку графа', event);
      this.worker?.terminate();
      this.worker = null;
      this.setMessage('Не удалось рассчитать раскладку графа');
    };

    const request: LayoutRequest = {
      nodeCount,
      edgeCount: model.edgeCount,
      edgeSources: model.edgeSources.slice(),
      edgeTargets: model.targets.slice(),
    };

    worker.postMessage(request, [
      request.edgeSources.buffer as ArrayBuffer,
      request.edgeTargets.buffer as ArrayBuffer,
    ]);
  }

  setMessage(message: string): void {
    this.status.textContent = message;
    this.status.hidden = message.length === 0;
  }

  setActiveWord(word: string | null): void {
    if (!this.model) return;

    if (!word) {
      this.setSelected(-1);
      return;
    }

    const index = this.model.findIndex(word);
    if (index >= 0) this.setSelected(index);
  }

  focusWord(word: string): boolean {
    if (!this.model) return false;

    const index = this.model.findIndex(word);
    if (index < 0) return false;

    this.setSelected(index);
    this.centerSelected();
    return true;
  }

  fit(): void {
    this.fitCamera(false);
    this.requestRender();
  }

  zoomIn(): void {
    this.zoomAt(this.width / 2, this.height / 2, 1.35);
  }

  zoomOut(): void {
    this.zoomAt(this.width / 2, this.height / 2, 1 / 1.35);
  }

  centerSelected(): boolean {
    if (this.selected < 0 || !this.positions || !this.grid) return false;

    const offset = this.selected * 2;
    this.cameraX = this.positions[offset];
    this.cameraY = this.positions[offset + 1];
    this.scale = clamp(Math.max(this.scale, this.fitScale * 6), this.minScale, this.maxScale);
    this.cameraTouched = true;
    this.requestRender();
    return true;
  }

  private cancelWorker(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  private handleResize(): void {
    const wasTouched = this.cameraTouched;
    this.measure();

    if (this.positions && this.model) {
      const fit = this.calculateFit();

      if (fit) {
        this.fitScale = fit.scale;
        this.minScale = fit.scale * 0.5;
        this.maxScale = fit.scale * 32;

        if (!wasTouched) {
          this.cameraX = fit.centerX;
          this.cameraY = fit.centerY;
          this.scale = fit.scale;
        } else {
          this.scale = clamp(this.scale, this.minScale, this.maxScale);
        }
      }
    }

    this.requestRender();
  }

  private measure(): void {
    const rect = this.canvas.getBoundingClientRect();
    this.width = Math.max(1, rect.width);
    this.height = Math.max(1, rect.height);
    this.devicePixelRatio = Math.min(window.devicePixelRatio || 1, 2);

    const pixelWidth = Math.max(1, Math.round(this.width * this.devicePixelRatio));
    const pixelHeight = Math.max(1, Math.round(this.height * this.devicePixelRatio));

    if (this.canvas.width !== pixelWidth || this.canvas.height !== pixelHeight) {
      this.canvas.width = pixelWidth;
      this.canvas.height = pixelHeight;
    }
  }

  private calculateFit(): FitResult | null {
    if (!this.grid || !this.positions || !this.model || this.model.words.length === 0) {
      return null;
    }

    const padding = Math.min(64, Math.min(this.width, this.height) * 0.1);
    const availableWidth = Math.max(1, this.width - padding * 2);
    const availableHeight = Math.max(1, this.height - padding * 2);
    const spanX = Math.max(this.grid.maxX - this.grid.minX, 1e-6);
    const spanY = Math.max(this.grid.maxY - this.grid.minY, 1e-6);

    const rawScale = Math.min(availableWidth / spanX, availableHeight / spanY);
    const scale = clamp(Number.isFinite(rawScale) && rawScale > 0 ? rawScale : 1, 0.0001, 5);

    return {
      scale,
      centerX: (this.grid.minX + this.grid.maxX) / 2,
      centerY: (this.grid.minY + this.grid.maxY) / 2,
    };
  }

  private fitCamera(markTouched: boolean): void {
    const fit = this.calculateFit();
    if (!fit) return;

    this.fitScale = fit.scale;
    this.minScale = fit.scale * 0.5;
    this.maxScale = fit.scale * 32;
    this.cameraX = fit.centerX;
    this.cameraY = fit.centerY;
    this.scale = fit.scale;
    this.cameraTouched = markTouched;
  }

  private buildSpatialIndex(): void {
    if (!this.positions || !this.model) return;

    const nodeCount = this.model.words.length;
    this.grid = new SpatialGrid(this.positions, nodeCount);
    this.screenX = new Float32Array(nodeCount);
    this.screenY = new Float32Array(nodeCount);
  }

  private clearCanvas(): void {
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private requestRender(): void {
    if (this.frame !== 0 || !this.pageVisible) return;

    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.draw();
    });
  }

  private draw(): void {
    const ctx = this.ctx;

    if (!this.model || !this.positions || !this.grid) {
      this.clearCanvas();
      return;
    }

    this.measure();

    const width = this.width;
    const height = this.height;
    if (width <= 2 || height <= 2) return;

    const dpr = this.devicePixelRatio;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const model = this.model;
    const nodeCount = model.words.length;
    const screenX = this.screenX;
    const screenY = this.screenY;
    const halfWidth = width / 2;
    const halfHeight = height / 2;
    const scale = this.scale;

    for (let i = 0; i < nodeCount; i++) {
      screenX[i] = (this.positions[i * 2] - this.cameraX) * scale + halfWidth;
      screenY[i] = (this.positions[i * 2 + 1] - this.cameraY) * scale + halfHeight;
    }

    const worldPadding = 28 / scale;
    const worldMinX = this.cameraX - halfWidth / scale - worldPadding;
    const worldMaxX = this.cameraX + halfWidth / scale + worldPadding;
    const worldMinY = this.cameraY - halfHeight / scale - worldPadding;
    const worldMaxY = this.cameraY + halfHeight / scale + worldPadding;

    const visibleNodes = this.grid.queryRect(
      worldMinX,
      worldMinY,
      worldMaxX,
      worldMaxY,
      this.visibleScratch,
    );

    const zoomRatio = this.scale / this.fitScale;
    const nodeRadius = this.nodeRadiusForZoom(zoomRatio);
    const hasSelection = this.selected >= 0;

    this.drawBaseEdges(ctx, model, nodeRadius, hasSelection, width, height);

    ctx.beginPath();
    for (let i = 0; i < visibleNodes.length; i++) {
      const node = visibleNodes[i];
      const x = screenX[node];
      const y = screenY[node];
      if (x < -nodeRadius - 2 || x > width + nodeRadius + 2) continue;
      if (y < -nodeRadius - 2 || y > height + nodeRadius + 2) continue;
      ctx.moveTo(x + nodeRadius, y);
      ctx.arc(x, y, nodeRadius, 0, TAU);
    }
    ctx.fillStyle = hasSelection ? 'rgba(148, 163, 184, 0.36)' : 'rgba(100, 116, 139, 0.82)';
    ctx.fill();

    if (hasSelection) {
      this.drawHighlightedEdges(
        ctx,
        this.highlightIncoming,
        INCOMING_COLOR,
        nodeRadius,
        width,
        height,
      );
      this.drawHighlightedEdges(
        ctx,
        this.highlightOutgoing,
        OUTGOING_COLOR,
        nodeRadius,
        width,
        height,
      );
      this.drawProbabilityLabels(ctx, nodeRadius, width, height);
    }

    this.drawLabels(ctx, model, nodeRadius, zoomRatio, width, height);
    this.drawFocusNodes(ctx, nodeRadius, width, height);
  }

  private drawBaseEdges(
    ctx: CanvasRenderingContext2D,
    model: MarkovModel,
    nodeRadius: number,
    hasSelection: boolean,
    width: number,
    height: number,
  ): void {
    const screenX = this.screenX;
    const screenY = this.screenY;
    const margin = 24;
    const rightLimit = width + margin;
    const bottomLimit = height + margin;
    let hasLines = false;

    ctx.beginPath();

    for (let edge = 0; edge < model.edgeCount; edge++) {
      const source = model.edgeSources[edge];
      const target = model.targets[edge];
      if (source === target) continue;

      const x1 = screenX[source];
      const y1 = screenY[source];
      const x2 = screenX[target];
      const y2 = screenY[target];

      if ((x1 < -margin && x2 < -margin) || (x1 > rightLimit && x2 > rightLimit)) continue;
      if ((y1 < -margin && y2 < -margin) || (y1 > bottomLimit && y2 > bottomLimit)) continue;

      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      hasLines = true;
    }

    const color = hasSelection ? 'rgba(100, 116, 139, 0.055)' : 'rgba(100, 116, 139, 0.17)';

    if (hasLines) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }

    let hasLoops = false;
    ctx.beginPath();

    for (let edge = 0; edge < model.edgeCount; edge++) {
      const source = model.edgeSources[edge];
      if (source !== model.targets[edge]) continue;

      const x = screenX[source];
      const y = screenY[source];
      if (x < -margin || x > rightLimit || y < -margin || y > bottomLimit) continue;

      const loopX = x + nodeRadius + 5;
      const loopRadius = 4;
      ctx.moveTo(loopX + loopRadius, y);
      ctx.arc(loopX, y, loopRadius, 0, TAU);
      hasLoops = true;
    }

    if (hasLoops) {
      ctx.strokeStyle = color;
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }
  }

  private drawHighlightedEdges(
    ctx: CanvasRenderingContext2D,
    edges: HighlightEdge[],
    color: string,
    nodeRadius: number,
    width: number,
    height: number,
  ): void {
    if (edges.length === 0) return;

    const screenX = this.screenX;
    const screenY = this.screenY;
    const margin = 30;
    const rightLimit = width + margin;
    const bottomLimit = height + margin;

    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.8;

    let hasLines = false;
    ctx.beginPath();

    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      if (edge.source === edge.target) continue;

      const x1 = screenX[edge.source];
      const y1 = screenY[edge.source];
      const x2 = screenX[edge.target];
      const y2 = screenY[edge.target];

      if ((x1 < -margin && x2 < -margin) || (x1 > rightLimit && x2 > rightLimit)) continue;
      if ((y1 < -margin && y2 < -margin) || (y1 > bottomLimit && y2 > bottomLimit)) continue;

      const dx = x2 - x1;
      const dy = y2 - y1;
      const length = Math.hypot(dx, dy);
      const startPadding = nodeRadius + 1;
      const endPadding = nodeRadius + 3;
      if (length <= startPadding + endPadding) continue;

      const ux = dx / length;
      const uy = dy / length;
      ctx.moveTo(x1 + ux * startPadding, y1 + uy * startPadding);
      ctx.lineTo(x2 - ux * endPadding, y2 - uy * endPadding);
      hasLines = true;
    }

    if (hasLines) ctx.stroke();

    let hasArrows = false;
    ctx.beginPath();

    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      if (edge.source === edge.target) continue;

      const x1 = screenX[edge.source];
      const y1 = screenY[edge.source];
      const x2 = screenX[edge.target];
      const y2 = screenY[edge.target];

      if ((x1 < -margin && x2 < -margin) || (x1 > rightLimit && x2 > rightLimit)) continue;
      if ((y1 < -margin && y2 < -margin) || (y1 > bottomLimit && y2 > bottomLimit)) continue;

      const dx = x2 - x1;
      const dy = y2 - y1;
      const length = Math.hypot(dx, dy);
      if (length <= nodeRadius * 2 + 8) continue;

      const ux = dx / length;
      const uy = dy / length;
      const tipX = x2 - ux * (nodeRadius + 2);
      const tipY = y2 - uy * (nodeRadius + 2);
      const baseX = tipX - ux * 7;
      const baseY = tipY - uy * 7;
      const normalX = -uy;
      const normalY = ux;

      ctx.moveTo(tipX, tipY);
      ctx.lineTo(baseX + normalX * 3.4, baseY + normalY * 3.4);
      ctx.lineTo(baseX - normalX * 3.4, baseY - normalY * 3.4);
      ctx.closePath();
      hasArrows = true;
    }

    if (hasArrows) ctx.fill();

    let hasLoops = false;
    ctx.beginPath();

    for (let i = 0; i < edges.length; i++) {
      const edge = edges[i];
      if (edge.source !== edge.target) continue;

      const x = screenX[edge.source];
      const y = screenY[edge.source];
      if (x < -margin || x > rightLimit || y < -margin || y > bottomLimit) continue;

      const loopX = x + nodeRadius + 6;
      const loopRadius = 4.5;
      ctx.moveTo(loopX + loopRadius, y);
      ctx.arc(loopX, y, loopRadius, 0, TAU);
      hasLoops = true;
    }

    if (hasLoops) ctx.stroke();
  }

  private drawProbabilityLabels(
    ctx: CanvasRenderingContext2D,
    nodeRadius: number,
    width: number,
    height: number,
  ): void {
    if (this.topOutgoing.length === 0) return;

    const screenX = this.screenX;
    const screenY = this.screenY;
    const node = this.selected;

    ctx.font = PROBABILITY_FONT;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let i = 0; i < this.topOutgoing.length; i++) {
      const edge = this.topOutgoing[i];
      let x: number;
      let y: number;

      if (edge.target === node) {
        x = screenX[node] + nodeRadius + 17;
        y = screenY[node];
      } else {
        const x1 = screenX[node];
        const y1 = screenY[node];
        const x2 = screenX[edge.target];
        const y2 = screenY[edge.target];
        const dx = x2 - x1;
        const dy = y2 - y1;
        const length = Math.hypot(dx, dy);
        if (length < 1) continue;

        x = (x1 + x2) / 2 + (-dy / length) * 12;
        y = (y1 + y2) / 2 + (dx / length) * 12;
      }

      if (x < -30 || x > width + 30 || y < -20 || y > height + 20) continue;

      const text = formatEdgeWeight(edge.probability);
      const textWidth = ctx.measureText(text).width;
      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      ctx.fillRect(x - textWidth / 2 - 4, y - 8, textWidth + 8, 16);
      ctx.fillStyle = OUTGOING_COLOR;
      ctx.fillText(text, x, y + 0.5);
    }
  }

  private drawLabels(
    ctx: CanvasRenderingContext2D,
    model: MarkovModel,
    nodeRadius: number,
    zoomRatio: number,
    width: number,
    height: number,
  ): void {
    ctx.font = LABEL_FONT;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';

    this.labelPoolCount = 0;

    const labelCap = zoomRatio >= 3.2 ? 160 : zoomRatio >= 1.65 ? 28 : 0;

    if (labelCap > 0) {
      const candidateLimit =
        zoomRatio >= 3.2 ? this.sortedByDegree.length : Math.min(120, this.sortedByDegree.length);
      let placed = 0;

      for (let order = 0; order < candidateLimit && placed < labelCap; order++) {
        const node = this.sortedByDegree[order];
        if (node === this.selected || node === this.hovered) continue;

        const x = this.screenX[node];
        const y = this.screenY[node];
        if (x < -40 || x > width + 40 || y < -20 || y > height + 20) continue;

        const label = this.labelFor(model.words[node]);
        const rect = this.placeLabel(x, y, nodeRadius, label.width, width, height);
        if (!rect) continue;

        ctx.fillStyle = 'rgba(255, 255, 255, 0.78)';
        ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
        ctx.fillStyle = '#334155';
        ctx.fillText(label.text, rect.x + 3, rect.y + 9);
        placed++;
      }
    }

    const focusNodes: number[] = [];
    if (this.hovered >= 0 && this.hovered !== this.selected) focusNodes.push(this.hovered);
    if (this.selected >= 0) focusNodes.push(this.selected);

    for (let i = 0; i < focusNodes.length; i++) {
      const node = focusNodes[i];
      if (node < 0 || node >= model.words.length) continue;

      const x = this.screenX[node];
      const y = this.screenY[node];
      if (x < -40 || x > width + 40 || y < -20 || y > height + 20) continue;

      const label = this.labelFor(model.words[node]);
      const heightPx = 18;
      const widthPx = label.width + 6;
      let left = x + nodeRadius + 5;

      if (left + widthPx > width - 4) left = x - nodeRadius - 5 - widthPx;
      left = clamp(left, 4, Math.max(4, width - widthPx - 4));
      const top = clamp(y - heightPx / 2, 4, Math.max(4, height - heightPx - 4));

      const isSelected = node === this.selected;
      ctx.fillStyle = isSelected ? OUTGOING_COLOR : '#0f172a';
      ctx.fillRect(left, top, widthPx, heightPx);
      ctx.fillStyle = '#ffffff';
      ctx.fillText(label.text, left + 3, top + 9);
    }
  }

  private drawFocusNodes(
    ctx: CanvasRenderingContext2D,
    nodeRadius: number,
    width: number,
    height: number,
  ): void {
    if (this.hovered >= 0 && this.hovered !== this.selected) {
      this.drawFocusNode(ctx, this.hovered, '#0f172a', 'rgba(15, 23, 42, 0.14)', nodeRadius, width, height);
    }

    if (this.selected >= 0) {
      this.drawFocusNode(ctx, this.selected, OUTGOING_COLOR, 'rgba(37, 99, 235, 0.16)', nodeRadius, width, height);
    }
  }

  private drawFocusNode(
    ctx: CanvasRenderingContext2D,
    node: number,
    color: string,
    haloColor: string,
    nodeRadius: number,
    width: number,
    height: number,
  ): void {
    const x = this.screenX[node];
    const y = this.screenY[node];
    if (x < -nodeRadius - 10 || x > width + nodeRadius + 10) return;
    if (y < -nodeRadius - 10 || y > height + nodeRadius + 10) return;

    ctx.beginPath();
    ctx.arc(x, y, nodeRadius + 6, 0, TAU);
    ctx.fillStyle = haloColor;
    ctx.fill();

    ctx.beginPath();
    ctx.arc(x, y, nodeRadius + 1.2, 0, TAU);
    ctx.fillStyle = color;
    ctx.fill();
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  private nodeRadiusForZoom(zoomRatio: number): number {
    return clamp(1.4 + Math.log2(Math.max(zoomRatio, 0.25)) * 0.65 + 0.6, 1.6, 5.5);
  }

  private placeLabel(
    x: number,
    y: number,
    nodeRadius: number,
    textWidth: number,
    width: number,
    height: number,
  ): LabelRect | null {
    if (this.labelPoolCount >= LABEL_POOL_SIZE) return null;

    const heightPx = 18;
    const widthPx = textWidth + 6;
    let left = x + nodeRadius + 5;

    if (left + widthPx > width - 4) left = x - nodeRadius - 5 - widthPx;
    left = clamp(left, 4, Math.max(4, width - widthPx - 4));
    const top = clamp(y - heightPx / 2, 4, Math.max(4, height - heightPx - 4));

    for (let i = 0; i < this.labelPoolCount; i++) {
      const other = this.labelPool[i];
      if (
        left < other.x + other.width &&
        left + widthPx > other.x &&
        top < other.y + other.height &&
        top + heightPx > other.y
      ) {
        return null;
      }
    }

    const rect = this.labelPool[this.labelPoolCount++];
    rect.x = left;
    rect.y = top;
    rect.width = widthPx;
    rect.height = heightPx;
    return rect;
  }

  private labelFor(word: string): CachedLabel {
    const cached = this.labelCache.get(word);
    if (cached) return cached;

    const ctx = this.ctx;
    const maxWidth = 150;
    let text = word;
    let width = ctx.measureText(text).width;

    if (width > maxWidth) {
      let low = 1;
      let high = word.length;

      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        const candidate = word.slice(0, middle) + '…';
        if (ctx.measureText(candidate).width <= maxWidth) {
          low = middle;
        } else {
          high = middle - 1;
        }
      }

      text = word.slice(0, Math.max(1, low)) + '…';
      width = ctx.measureText(text).width;
    }

    const label = { text, width };
    this.labelCache.set(word, label);
    return label;
  }

  private setSelected(index: number): void {
    if (this.selected === index) return;

    this.selected = index;
    this.updateSelectionData();
    this.requestRender();
  }

  private updateSelectionData(): void {
    if (!this.model || this.selected < 0) {
      this.topOutgoing = [];
      this.highlightOutgoing = [];
      this.highlightIncoming = [];
      return;
    }

    const model = this.model;
    const node = this.selected;

    const outgoing: HighlightEdge[] = model
      .getOutgoing(node)
      .map((edge) => ({
        source: node,
        target: edge.target,
        probability: edge.probability,
      }))
      .sort((a, b) => b.probability - a.probability || a.target - b.target);

    this.topOutgoing = outgoing.slice(0, 5).map((edge) => ({
      target: edge.target,
      probability: edge.probability,
    }));
    this.highlightOutgoing = outgoing.slice(0, MAX_HIGHLIGHT_OUTGOING);

    const incoming: HighlightEdge[] = [];
    const incomingStart = model.incomingOffsets[node];
    const incomingEnd = model.incomingOffsets[node + 1];

    for (let edge = incomingStart; edge < incomingEnd; edge++) {
      const source = model.incomingSources[edge];
      if (source === node) continue;
      incoming.push({
        source,
        target: node,
        probability: model.incomingProbabilities[edge],
      });
    }

    incoming.sort((a, b) => b.probability - a.probability || a.source - b.source);
    this.highlightIncoming = incoming.slice(0, MAX_HIGHLIGHT_INCOMING);
  }

  private zoomAt(screenX: number, screenY: number, factor: number): void {
    if (!this.positions) return;

    const nextScale = clamp(this.scale * factor, this.minScale, this.maxScale);
    if (nextScale === this.scale) return;

    const worldX = this.cameraX + (screenX - this.width / 2) / this.scale;
    const worldY = this.cameraY + (screenY - this.height / 2) / this.scale;

    this.cameraX = worldX - (screenX - this.width / 2) / nextScale;
    this.cameraY = worldY - (screenY - this.height / 2) / nextScale;
    this.scale = nextScale;
    this.cameraTouched = true;
    this.requestRender();
  }

  private panBy(deltaX: number, deltaY: number): void {
    this.cameraX -= deltaX / this.scale;
    this.cameraY -= deltaY / this.scale;
    this.cameraTouched = true;
    this.requestRender();
  }

  private nodeAtScreen(x: number, y: number): number {
    if (!this.grid || !this.positions) return -1;

    const worldX = this.cameraX + (x - this.width / 2) / this.scale;
    const worldY = this.cameraY + (y - this.height / 2) / this.scale;
    const zoomRatio = this.scale / this.fitScale;
    const hitRadius = Math.max(9, this.nodeRadiusForZoom(zoomRatio) + 5);

    return this.grid.findNearest(worldX, worldY, hitRadius / this.scale);
  }

  private eventPosition(event: PointerEvent | WheelEvent): PointerPoint {
    const rect = this.stage.getBoundingClientRect();
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    };
  }

  private updateHover(x: number, y: number): void {
    const node = this.nodeAtScreen(x, y);

    if (node !== this.hovered) {
      this.hovered = node;
      this.updateTooltip();
      this.canvas.style.cursor = node >= 0 ? 'pointer' : 'grab';
      this.requestRender();
    }

    if (node >= 0) this.positionTooltip(x, y);
  }

  private updateTooltip(): void {
    if (this.hovered < 0 || !this.model) {
      this.tooltip.hidden = true;
      return;
    }

    const model = this.model;
    const index = this.hovered;
    const outgoing = model
      .getOutgoing(index)
      .sort((a, b) => b.probability - a.probability || a.target - b.target);
    const incomingCount = model.getIncomingCount(index);

    const title = document.createElement('div');
    title.className = 'graph-tooltip-title';
    title.textContent = model.words[index];

    const meta = document.createElement('div');
    meta.className = 'graph-tooltip-meta';
    meta.textContent = `Входящие: ${incomingCount} · Исходящие: ${outgoing.length}`;

    const content: HTMLElement[] = [title, meta];

    if (outgoing.length > 0) {
      const list = document.createElement('div');
      list.className = 'graph-tooltip-list';

      for (let i = 0; i < Math.min(4, outgoing.length); i++) {
        const edge = outgoing[i];
        const row = document.createElement('div');
        row.className = 'graph-tooltip-row';

        const word = document.createElement('span');
        word.textContent = `→ ${model.words[edge.target]}`;

        const probability = document.createElement('span');
        probability.textContent = formatProbability(edge.probability);

        row.append(word, probability);
        list.append(row);
      }

      content.push(list);
    }

    this.tooltip.replaceChildren(...content);
    this.tooltip.hidden = false;
  }

  private positionTooltip(x: number, y: number): void {
    if (this.tooltip.hidden) return;

    const stageRect = this.stage.getBoundingClientRect();
    const tooltipWidth = this.tooltip.offsetWidth;
    const tooltipHeight = this.tooltip.offsetHeight;
    const gap = 14;

    let left = x + gap;
    let top = y + gap;

    if (left + tooltipWidth > stageRect.width - 8) left = x - tooltipWidth - gap;
    if (top + tooltipHeight > stageRect.height - 8) top = y - tooltipHeight - gap;

    left = clamp(left, 8, Math.max(8, stageRect.width - tooltipWidth - 8));
    top = clamp(top, 8, Math.max(8, stageRect.height - tooltipHeight - 8));

    this.tooltip.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  private hideTooltip(): void {
    this.tooltip.hidden = true;
    this.hovered = -1;
  }

  private readonly handlePointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;

    const position = this.eventPosition(event);
    this.pointers.set(event.pointerId, position);

    try {
      this.canvas.setPointerCapture(event.pointerId);
    } catch {
      // Захват указателя может быть недоступен в синтетических событиях.
    }

    if (this.pointers.size === 1) {
      this.drag = {
        id: event.pointerId,
        startX: position.x,
        startY: position.y,
        cameraX: this.cameraX,
        cameraY: this.cameraY,
        moved: false,
      };
      this.pinch = null;
      this.canvas.style.cursor = 'grabbing';
      this.hideTooltip();
      this.requestRender();
    } else if (this.pointers.size === 2) {
      this.drag = null;
      const points = Array.from(this.pointers.values());
      const [first, second] = points;
      this.pinch = {
        distance: Math.hypot(first.x - second.x, first.y - second.y),
        midX: (first.x + second.x) / 2,
        midY: (first.y + second.y) / 2,
      };
      this.hovered = -1;
      this.tooltip.hidden = true;
      this.requestRender();
    }
  };

  private readonly handlePointerMove = (event: PointerEvent): void => {
    const position = this.eventPosition(event);

    if (this.pointers.has(event.pointerId)) {
      this.pointers.set(event.pointerId, position);

      if (this.pointers.size === 2) {
        const points = Array.from(this.pointers.values());
        const [first, second] = points;
        const distance = Math.hypot(first.x - second.x, first.y - second.y);
        const midX = (first.x + second.x) / 2;
        const midY = (first.y + second.y) / 2;

        if (this.pinch && this.pinch.distance > 0 && distance > 0) {
          const factor = distance / this.pinch.distance;
          this.zoomAt(midX, midY, factor);
          this.panBy(midX - this.pinch.midX, midY - this.pinch.midY);
        }

        this.pinch = { distance, midX, midY };
        return;
      }

      if (this.drag && this.drag.id === event.pointerId) {
        const deltaX = position.x - this.drag.startX;
        const deltaY = position.y - this.drag.startY;

        if (!this.drag.moved && Math.hypot(deltaX, deltaY) > 4) {
          this.drag.moved = true;
        }

        if (this.drag.moved) {
          this.cameraX = this.drag.cameraX - deltaX / this.scale;
          this.cameraY = this.drag.cameraY - deltaY / this.scale;
          this.cameraTouched = true;
          this.requestRender();
        }
        return;
      }

      return;
    }

    this.updateHover(position.x, position.y);
  };

  private readonly handlePointerUp = (event: PointerEvent): void => {
    const position = this.eventPosition(event);
    const wasSinglePointer = this.pointers.size === 1;
    const drag = this.drag;

    this.pointers.delete(event.pointerId);

    try {
      this.canvas.releasePointerCapture(event.pointerId);
    } catch {
      // Указатель уже мог быть освобождён браузером.
    }

    if (this.pointers.size < 2) this.pinch = null;

    if (wasSinglePointer && drag && drag.id === event.pointerId) {
      this.drag = null;
      this.canvas.style.cursor = 'grab';

      if (!drag.moved) {
        const node = this.nodeAtScreen(position.x, position.y);
        this.setSelected(node);
        this.canvas.style.cursor = node >= 0 ? 'pointer' : 'grab';
      }
    } else if (this.pointers.size === 0) {
      this.drag = null;
      this.canvas.style.cursor = 'grab';
    }

    if (this.pointers.size === 0) {
      this.updateHover(position.x, position.y);
    }
  };

  private readonly handlePointerCancel = (event: PointerEvent): void => {
    this.pointers.delete(event.pointerId);
    if (this.pointers.size < 2) this.pinch = null;
    if (this.pointers.size === 0) {
      this.drag = null;
      this.pinch = null;
      this.canvas.style.cursor = 'grab';
    }
  };

  private readonly handlePointerLeave = (): void => {
    if (this.pointers.size > 0) return;

    if (this.hovered >= 0) {
      this.hovered = -1;
      this.tooltip.hidden = true;
      this.canvas.style.cursor = 'grab';
      this.requestRender();
    } else {
      this.tooltip.hidden = true;
    }
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    if (!event.ctrlKey && !event.metaKey) return;

    event.preventDefault();
    const position = this.eventPosition(event);
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    this.zoomAt(position.x, position.y, Math.exp(-delta * 0.0018));
  };
}
