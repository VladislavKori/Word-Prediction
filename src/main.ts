import './style.css'
import { GraphView } from './graph/GraphView'
import { MarkovModel } from './model'

const inputField = document.querySelector<HTMLTextAreaElement>('#input')!
const predictionField = document.querySelector<HTMLSpanElement>('#prediction')!

const graphStage = document.querySelector<HTMLElement>('#graph-stage')!
const graphCanvas = document.querySelector<HTMLCanvasElement>('#graph-canvas')!
const graphTooltip = document.querySelector<HTMLElement>('#graph-tooltip')!
const graphStatus = document.querySelector<HTMLElement>('#graph-status')!
const graphSearch = document.querySelector<HTMLInputElement>('#graph-search')!
const graphWords = document.querySelector<HTMLDataListElement>('#graph-words')!
const graphZoomIn = document.querySelector<HTMLButtonElement>('#graph-zoom-in')!
const graphZoomOut = document.querySelector<HTMLButtonElement>('#graph-zoom-out')!
const graphCenter = document.querySelector<HTMLButtonElement>('#graph-center')!
const graphFit = document.querySelector<HTMLButtonElement>('#graph-fit')!
const modelSelect = document.querySelector<HTMLSelectElement>('#model-select')!

const modelModules = import.meta.glob('./models/model_*.json', {
  import: 'default',
}) as Record<string, () => Promise<unknown>>

const MODEL_FILES = ['Разговор', 'Басни_Крылова'] as const

type ModelLoader = () => Promise<unknown>

const modelLoaders = new Map<string, ModelLoader>()

for (const fileName of MODEL_FILES) {
  const key = `./models/model_${fileName}.json`
  const loader = modelModules[key]
  if (!loader) continue

  modelLoaders.set(fileName, loader)

  const option = document.createElement('option')
  option.value = fileName
  option.textContent = fileName.replaceAll('_', ' ')
  modelSelect.append(option)
}

const graph = new GraphView(graphStage, graphCanvas, graphTooltip, graphStatus)

let currentModel: MarkovModel | null = null
let activeModelId = ''
let loadVersion = 0
let predictWord = ''
let lastActiveWord: string | null | undefined = undefined

const textCleaner = (text: string): string => {
  return text
    .replace(/[^A-Za-zА-Яа-яЁё ]/g, '')
    .toLocaleLowerCase('ru-RU');
}

function autoResize() {
  inputField.style.height = 'auto';
  inputField.style.height = inputField.scrollHeight + 'px';
}

const update = () => {
  const words = textCleaner(inputField.value).split(' ').filter(el => el.length !== 0);
  const lastWord = words[words.length - 1] ?? '';
  predictWord = currentModel ? currentModel.nextWord(lastWord) : '';
  renderPredictWord(addSpaceToStartPredict(inputField.value, predictWord));

  if (lastWord !== lastActiveWord) {
    lastActiveWord = lastWord;
    graph.setActiveWord(lastWord.length > 0 ? lastWord : null);
  }
}

const renderPredictWord = (predicted: string) => {
  const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  predictionField.innerHTML = `<span style="color:transparent">${esc(inputField.value)}</span>${esc(predicted)}`;
  autoResize();
}

const addSpaceToStartPredict = (current: string, predict: string) => {
  const hasEndSpace = current[current.length - 1] === ' ';
  if (hasEndSpace) return predict;
  return ` ${predict}`;
}

const populateWordList = (words: string[]) => {
  const fragment = document.createDocumentFragment();

  for (let i = 0; i < words.length; i++) {
    const option = document.createElement('option');
    option.value = words[i];
    fragment.append(option);
  }

  graphWords.replaceChildren(fragment);
}

const loadModel = async (modelId: string) => {
  const loader = modelLoaders.get(modelId);
  if (!loader) return;

  const version = ++loadVersion;
  modelSelect.disabled = true;
  graph.setMessage('Загрузка модели…');

  try {
    const raw = await loader();
    if (version !== loadVersion) return;

    const model = new MarkovModel(raw);
    currentModel = model;
    activeModelId = modelId;
    modelSelect.disabled = false;
    lastActiveWord = undefined;

    populateWordList(model.words);
    graphSearch.value = '';
    graph.setModel(model);
    update();
  } catch (error) {
    if (version !== loadVersion) return;

    console.error('Не удалось загрузить модель', error);
    modelSelect.disabled = false;
    if (activeModelId) modelSelect.value = activeModelId;
    graph.setMessage(activeModelId ? '' : 'Не удалось загрузить модель');
  }
}

inputField.addEventListener('input', update);
inputField.addEventListener('keydown', e => {
  if (e.key === 'Tab') {
    e.preventDefault();
    inputField.value = `${inputField.value}${addSpaceToStartPredict(inputField.value, predictWord)}`;
    predictWord = '';
    renderPredictWord(predictWord);
    update();
  }
});
inputField.addEventListener('focusout', () => {
  predictWord = '';
  renderPredictWord(predictWord);
});

graphZoomIn.addEventListener('click', () => graph.zoomIn());
graphZoomOut.addEventListener('click', () => graph.zoomOut());
graphFit.addEventListener('click', () => graph.fit());
graphCenter.addEventListener('click', () => {
  graph.centerSelected();
});

const focusSearchWord = () => {
  const word = graphSearch.value.trim();
  if (!word) return;

  if (graph.focusWord(word)) {
    graphSearch.blur();
  }
};

graphSearch.addEventListener('change', focusSearchWord);
graphSearch.addEventListener('keydown', event => {
  if (event.key === 'Enter') {
    event.preventDefault();
    focusSearchWord();
  }
});

modelSelect.addEventListener('change', () => {
  void loadModel(modelSelect.value);
});

if (modelLoaders.size > 0) {
  const initialModel = modelLoaders.has('Разговор')
    ? 'Разговор'
    : modelLoaders.keys().next().value!;
  modelSelect.value = initialModel;
  void loadModel(initialModel);
} else {
  graph.setMessage('Модели не найдены');
}

update();
