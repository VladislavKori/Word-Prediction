export type SparseModelData = {
  words: string[];
  rowOffsets: number[];
  targets: number[];
  probabilities: number[];
};

export type ModelEdge = {
  target: number;
  probability: number;
};

/**
 * Разреженная модель цепи Маркова в формате CSR.
 * Исходящие переходы хранятся в targets/probabilities,
 * входящие — в отдельной CSR-структуре, которая строится один раз.
 */
export class MarkovModel {
  readonly words: string[];
  readonly rowOffsets: Uint32Array;
  readonly targets: Uint32Array;
  readonly probabilities: Float32Array;
  readonly edgeSources: Uint32Array;
  readonly edgeCount: number;

  readonly incomingOffsets: Uint32Array;
  readonly incomingSources: Uint32Array;
  readonly incomingProbabilities: Float32Array;

  private readonly wordToIndex: Map<string, number>;

  constructor(raw: unknown) {
    const data = parseSparseModel(raw);

    this.words = data.words;
    this.rowOffsets = Uint32Array.from(data.rowOffsets);
    this.targets = Uint32Array.from(data.targets);
    this.probabilities = Float32Array.from(data.probabilities);
    this.edgeCount = this.targets.length;

    const nodeCount = this.words.length;
    const edgeCount = this.edgeCount;

    const edgeSources = new Uint32Array(edgeCount);
    for (let source = 0; source < nodeCount; source++) {
      for (let edge = this.rowOffsets[source]; edge < this.rowOffsets[source + 1]; edge++) {
        edgeSources[edge] = source;
      }
    }
    this.edgeSources = edgeSources;

    const incomingCounts = new Uint32Array(nodeCount);
    for (let edge = 0; edge < edgeCount; edge++) {
      incomingCounts[this.targets[edge]]++;
    }

    const incomingOffsets = new Uint32Array(nodeCount + 1);
    for (let i = 0; i < nodeCount; i++) {
      incomingOffsets[i + 1] = incomingOffsets[i] + incomingCounts[i];
    }

    const incomingSources = new Uint32Array(edgeCount);
    const incomingProbabilities = new Float32Array(edgeCount);
    const cursors = incomingOffsets.slice(0, nodeCount);

    for (let source = 0; source < nodeCount; source++) {
      for (let edge = this.rowOffsets[source]; edge < this.rowOffsets[source + 1]; edge++) {
        const target = this.targets[edge];
        const position = cursors[target]++;
        incomingSources[position] = source;
        incomingProbabilities[position] = this.probabilities[edge];
      }
    }

    this.incomingOffsets = incomingOffsets;
    this.incomingSources = incomingSources;
    this.incomingProbabilities = incomingProbabilities;

    this.wordToIndex = new Map();
    for (let i = 0; i < this.words.length; i++) {
      this.wordToIndex.set(this.words[i], i);
    }
  }

  findIndex(word: string): number {
    const normalized = word.trim().toLocaleLowerCase('ru-RU');
    return this.wordToIndex.get(normalized) ?? -1;
  }

  nextWord(currentWord: string): string {
    const index = this.wordToIndex.get(currentWord) ?? -1;
    if (index < 0) return '';

    const start = this.rowOffsets[index];
    const end = this.rowOffsets[index + 1];
    if (start === end) return '';

    const probability = Math.random();
    let accumulated = 0;
    let lastTarget = -1;

    for (let edge = start; edge < end; edge++) {
      accumulated += this.probabilities[edge];
      lastTarget = this.targets[edge];
      if (probability <= accumulated) {
        return this.words[lastTarget];
      }
    }

    // Из-за округления Float32 сумма строки может быть чуть меньше единицы.
    return lastTarget >= 0 ? this.words[lastTarget] : '';
  }

  getOutgoing(index: number): ModelEdge[] {
    const result: ModelEdge[] = [];
    if (index < 0 || index >= this.words.length) return result;

    for (let edge = this.rowOffsets[index]; edge < this.rowOffsets[index + 1]; edge++) {
      result.push({
        target: this.targets[edge],
        probability: this.probabilities[edge],
      });
    }

    return result;
  }

  getOutgoingCount(index: number): number {
    if (index < 0 || index >= this.words.length) return 0;
    return this.rowOffsets[index + 1] - this.rowOffsets[index];
  }

  getIncomingCount(index: number): number {
    if (index < 0 || index >= this.words.length) return 0;
    return this.incomingOffsets[index + 1] - this.incomingOffsets[index];
  }
}

function parseSparseModel(raw: unknown): SparseModelData {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Некорректный формат модели');
  }

  const candidate = raw as Partial<SparseModelData>;
  const { words, rowOffsets, targets, probabilities } = candidate;

  if (
    !Array.isArray(words) ||
    !Array.isArray(rowOffsets) ||
    !Array.isArray(targets) ||
    !Array.isArray(probabilities)
  ) {
    throw new Error('Модель должна содержать words, rowOffsets, targets и probabilities');
  }

  if (!words.every((word) => typeof word === 'string')) {
    throw new Error('words должен быть массивом строк');
  }

  const nodeCount = words.length;
  if (rowOffsets.length !== nodeCount + 1) {
    throw new Error('Длина rowOffsets должна быть на единицу больше числа слов');
  }

  if (!rowOffsets.every((offset) => Number.isInteger(offset) && offset >= 0)) {
    throw new Error('rowOffsets должен содержать целые неотрицательные числа');
  }

  if (rowOffsets[0] !== 0) {
    throw new Error('Первый элемент rowOffsets должен быть равен нулю');
  }

  for (let i = 1; i < rowOffsets.length; i++) {
    if (rowOffsets[i] < rowOffsets[i - 1]) {
      throw new Error('rowOffsets должен быть неубывающим');
    }
  }

  if (targets.length !== probabilities.length) {
    throw new Error('targets и probabilities должны быть одинаковой длины');
  }

  if (rowOffsets[nodeCount] !== targets.length) {
    throw new Error('Последний элемент rowOffsets должен совпадать с числом переходов');
  }

  if (
    !targets.every(
      (target) => Number.isInteger(target) && target >= 0 && target < nodeCount,
    )
  ) {
    throw new Error('targets содержит индекс вне диапазона слов');
  }

  if (
    !probabilities.every(
      (probability) =>
        typeof probability === 'number' &&
        Number.isFinite(probability) &&
        probability >= 0,
    )
  ) {
    throw new Error('probabilities должен содержать неотрицательные числа');
  }

  return {
    words,
    rowOffsets,
    targets,
    probabilities,
  };
}
