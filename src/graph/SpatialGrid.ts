export class SpatialGrid {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;

  private readonly positions: Float32Array;
  private readonly cellSize: number;
  private readonly columns: number;
  private readonly rows: number;
  private readonly cells: number[][];

  constructor(positions: Float32Array, nodeCount: number) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < nodeCount; i++) {
      const x = positions[i * 2];
      const y = positions[i * 2 + 1];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }

    if (nodeCount === 0) {
      minX = minY = 0;
      maxX = maxY = 0;
    }

    this.positions = positions;
    this.minX = minX;
    this.minY = minY;
    this.maxX = maxX;
    this.maxY = maxY;

    const spanX = Math.max(maxX - minX, 1e-6);
    const spanY = Math.max(maxY - minY, 1e-6);
    const targetCells = Math.max(1, Math.min(96, Math.ceil(Math.sqrt(nodeCount))));

    this.cellSize = Math.max(spanX, spanY) / targetCells;
    this.columns = Math.max(1, Math.floor(spanX / this.cellSize) + 1);
    this.rows = Math.max(1, Math.floor(spanY / this.cellSize) + 1);

    const cellCount = this.columns * this.rows;
    const cells: number[][] = new Array(cellCount);
    for (let i = 0; i < cellCount; i++) cells[i] = [];

    for (let i = 0; i < nodeCount; i++) {
      const column = Math.min(
        this.columns - 1,
        Math.max(0, Math.floor((positions[i * 2] - minX) / this.cellSize)),
      );
      const row = Math.min(
        this.rows - 1,
        Math.max(0, Math.floor((positions[i * 2 + 1] - minY) / this.cellSize)),
      );
      cells[row * this.columns + column].push(i);
    }

    this.cells = cells;
  }

  queryRect(minX: number, minY: number, maxX: number, maxY: number, result: number[]): number[] {
    result.length = 0;

    if (maxX < this.minX || minX > this.maxX || maxY < this.minY || minY > this.maxY) {
      return result;
    }

    const startColumn = this.clampColumn(Math.floor((minX - this.minX) / this.cellSize));
    const endColumn = this.clampColumn(Math.floor((maxX - this.minX) / this.cellSize));
    const startRow = this.clampRow(Math.floor((minY - this.minY) / this.cellSize));
    const endRow = this.clampRow(Math.floor((maxY - this.minY) / this.cellSize));

    for (let row = startRow; row <= endRow; row++) {
      const rowOffset = row * this.columns;
      for (let column = startColumn; column <= endColumn; column++) {
        const cell = this.cells[rowOffset + column];
        for (let i = 0; i < cell.length; i++) {
          result.push(cell[i]);
        }
      }
    }

    return result;
  }

  findNearest(x: number, y: number, maxDistance: number): number {
    if (x < this.minX - maxDistance || x > this.maxX + maxDistance) return -1;
    if (y < this.minY - maxDistance || y > this.maxY + maxDistance) return -1;

    const maxDistanceSquared = maxDistance * maxDistance;
    const startColumn = this.clampColumn(
      Math.floor((x - maxDistance - this.minX) / this.cellSize),
    );
    const endColumn = this.clampColumn(
      Math.floor((x + maxDistance - this.minX) / this.cellSize),
    );
    const startRow = this.clampRow(
      Math.floor((y - maxDistance - this.minY) / this.cellSize),
    );
    const endRow = this.clampRow(
      Math.floor((y + maxDistance - this.minY) / this.cellSize),
    );

    let nearest = -1;
    let nearestDistance = maxDistanceSquared;

    for (let row = startRow; row <= endRow; row++) {
      const rowOffset = row * this.columns;
      for (let column = startColumn; column <= endColumn; column++) {
        const cell = this.cells[rowOffset + column];
        for (let i = 0; i < cell.length; i++) {
          const node = cell[i];
          const dx = this.positions[node * 2] - x;
          const dy = this.positions[node * 2 + 1] - y;
          const distance = dx * dx + dy * dy;
          if (distance <= nearestDistance) {
            nearestDistance = distance;
            nearest = node;
          }
        }
      }
    }

    return nearest;
  }

  private clampColumn(column: number): number {
    return Math.min(this.columns - 1, Math.max(0, column));
  }

  private clampRow(row: number): number {
    return Math.min(this.rows - 1, Math.max(0, row));
  }
}
