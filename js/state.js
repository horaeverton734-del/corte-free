export const LAYER_COLORS = [
  '#000000', '#ef4444', '#3b82f6', '#22c55e', '#f59e0b',
  '#a855f7', '#06b6d4', '#ec4899', '#84cc16', '#f97316',
  '#fb923c', '#38bdf8' // Índices 10 e 11 = Tool Layers T1 e T2
];

export const DEFAULT_MDF_PRESETS = [
  { id: 'mdf3-cut', name: 'MDF 3mm - Corte', mode: 'line', speed: 240, maxPower: 90, minPower: 20, passes: 2, kerf: 0.1, interval: 0.1, overscan: 2, crossHatch: false, dither: 'jarvis', tabCount: 0, tabSize: 1.5 },
  { id: 'mdf3-line', name: 'MDF 3mm - Gravação Linha', mode: 'line', speed: 1200, maxPower: 35, minPower: 10, passes: 1, kerf: 0, interval: 0.1, overscan: 2, crossHatch: false, dither: 'jarvis', tabCount: 0, tabSize: 1.5 },
  { id: 'mdf3-fill', name: 'MDF 3mm - Gravação Fill', mode: 'fill', speed: 2500, maxPower: 45, minPower: 10, passes: 1, kerf: 0, interval: 0.12, overscan: 3, crossHatch: false, dither: 'jarvis', tabCount: 0, tabSize: 1.5 },
  { id: 'mdf6-cut', name: 'MDF 6mm - Corte', mode: 'line', speed: 150, maxPower: 95, minPower: 25, passes: 4, kerf: 0.12, interval: 0.1, overscan: 2, crossHatch: false, dither: 'jarvis', tabCount: 0, tabSize: 1.5 },
  { id: 'mdf-photo', name: 'MDF - Foto Dither Jarvis', mode: 'image', speed: 2200, maxPower: 55, minPower: 0, passes: 1, kerf: 0, interval: 0.1, overscan: 3, crossHatch: false, dither: 'jarvis', tabCount: 0, tabSize: 1.5 }
];

function createDefaultLayers() {
  return LAYER_COLORS.map((color, idx) => {
    const isTool = idx >= 10;
    return {
      id: idx,
      code: isTool ? `T${idx - 9}` : `C0${idx}`,
      isTool,
      color,
      mode: isTool ? 'tool' : (idx === 1 ? 'line' : idx === 0 ? 'fill' : 'line'),
      speed: idx === 1 ? 240 : 2000,
      maxPower: idx === 1 ? 90 : 40,
      minPower: idx === 1 ? 20 : 10,
      passes: idx === 1 ? 2 : 1,
      interval: 0.12,
      overscan: 2.5,
      crossHatch: false,
      kerf: 0,
      dither: 'jarvis',
      tabCount: 0,
      tabSize: 1.5,
      output: !isTool,
      show: true
    };
  });
}

export const state = {
  machine: {
    width: 400,
    height: 400,
    sMax: 1000,
    origin: 'bottom-left',
    startFrom: 'absolute', // 'absolute' | 'current' | 'user'
    userOrigin: { x: 0, y: 0 },
    framePower: 1.5,
    frameSpeed: 3000,
    accel: 500,
    rotary: {
      enabled: false,
      diameter: 75,
      circumferenceScale: 1
    }
  },
  camera: {
    enabled: false,
    opacity: 0.45,
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    videoEl: null
  },
  tool: 'select', // 'select' | 'nodes' | 'rect' | 'ellipse' | 'line' | 'text'
  activeLayer: 0,
  layerCache: null,
  shapes: [],
  selectedIds: new Set(),
  layers: createDefaultLayers(),
  history: [],
  redoStack: [],
  nextId: 1,
  view: {
    zoom: 1.4,
    panX: 60,
    panY: 40
  },
  grbl: {
    connected: false,
    state: 'Desconectado',
    mpos: { x: 0, y: 0, z: 0 },
    running: false,
    paused: false
  }
};

export function genId() {
  return `shp_${state.nextId++}`;
}

export function pushHistory() {
  const snapshot = JSON.stringify({
    shapes: state.shapes.map(s => {
      if (s.type === 'image') {
        const { imgEl, ...rest } = s;
        return rest;
      }
      return s;
    }),
    layers: state.layers
  });
  state.history.push(snapshot);
  if (state.history.length > 40) state.history.shift();
  state.redoStack = [];
}

export function loadMaterialPresets() {
  try {
    const saved = localStorage.getItem('cortefree_materials');
    if (saved) return JSON.parse(saved);
  } catch {}
  return [...DEFAULT_MDF_PRESETS];
}

export function saveMaterialPresets(list) {
  localStorage.setItem('cortefree_materials', JSON.stringify(list));
}
