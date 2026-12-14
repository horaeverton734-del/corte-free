import { state, LAYER_COLORS, genId, pushHistory, loadMaterialPresets, saveMaterialPresets } from './state.js';
import { WorkspaceCanvas } from './canvas.js';
import { parseSVG, parseDXF } from './importers.js';
import { generateJob } from './cam.js';
import { LaserSim3D } from './sim3d.js';
import { grbl } from './grbl.js';
import { getSelectionBounds, rotatePoint, offsetPolyline, isClosedPoly } from './geometry.js';
import { convertShapeToPath, booleanShapes, traceImageShape, exportToSVG, exportToDXF, generateQRShape, nestShapesOnBed } from './vector_ops.js';
import { askAIDesigner, generateAIImage, loadAIConfig, saveAIConfig } from './ai_designer.js';

if ('serviceWorker' in navigator) {
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    navigator.serviceWorker.getRegistrations().then(regs => regs.forEach(r => r.unregister()));
    if (window.caches) caches.keys().then(keys => keys.forEach(k => caches.delete(k)));
  } else {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

const mainCanvasEl = document.getElementById('mainCanvas');
const ws = new WorkspaceCanvas(mainCanvasEl, onCanvasUpdate);
ws.fitToBed();

let editingLayerId = 0;
let previewData = null;
let prevPlaying = false;
let prevAnimId = null;
let sim3d = null;
let sim3dPlaying = false;
let sim3dJob = null;
let camStream = null;
let camAnimId = null;

// --- UI RENDERING ---
function renderPalette() {
  const pal = document.getElementById('colorPalette');
  pal.innerHTML = '';
  LAYER_COLORS.forEach((color, idx) => {
    const btn = document.createElement('div');
    btn.className = `color-btn ${state.activeLayer === idx ? 'active' : ''}`;
    btn.style.background = color;
    btn.title = idx >= 10 ? `Tool Layer T${idx - 9} (Não vai pro laser)` : `Camada C0${idx}`;
    btn.onclick = () => {
      state.activeLayer = idx;
      if (state.selectedIds.size > 0) {
        pushHistory();
        state.shapes.forEach(s => { if (state.selectedIds.has(s.id)) s.layer = idx; });
      }
      renderPalette();
      renderLayers();
      ws.draw();
    };
    pal.appendChild(btn);
  });
}

function renderLayers() {
  const tbody = document.getElementById('layersBody');
  tbody.innerHTML = '';
  const usedIds = new Set(state.shapes.map(s => s.layer));

  state.layers.forEach(layer => {
    if (!usedIds.has(layer.id) && layer.id !== state.activeLayer) return;
    const tr = document.createElement('tr');
    if (layer.id === state.activeLayer) tr.classList.add('selected');

    const info = layer.isTool ? 'GUIA' : `${layer.speed} / ${layer.maxPower}%${layer.passes > 1 ? ` (${layer.passes}x)` : ''}`;
    tr.innerHTML = `
      <td><span class="layer-swatch" style="background:${layer.color}"></span>${layer.code}</td>
      <td>${layer.mode.toUpperCase()}</td>
      <td>${info}</td>
      <td><input type="checkbox" ${layer.output ? 'checked' : ''} ${layer.isTool ? 'disabled' : ''} data-act="out" /></td>
      <td><input type="checkbox" ${layer.show ? 'checked' : ''} data-act="show" /></td>
    `;

    tr.onclick = e => {
      if (e.target.tagName === 'INPUT') {
        const act = e.target.dataset.act;
        if (act === 'out') layer.output = e.target.checked;
        if (act === 'show') { layer.show = e.target.checked; ws.draw(); }
        return;
      }
      state.activeLayer = layer.id;
      renderPalette();
      renderLayers();
    };

    tr.ondblclick = () => { if (!layer.isTool) openCutModal(layer.id); };
    tbody.appendChild(tr);
  });
}

function renderMaterials() {
  const sel = document.getElementById('materialSelect');
  const presets = loadMaterialPresets();
  sel.innerHTML = '';
  presets.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    sel.appendChild(opt);
  });
}

function onCanvasUpdate(info) {
  if (info && info.mouseWorld) {
    document.getElementById('statusCoords').textContent =
      `X: ${info.mouseWorld.x.toFixed(1)} mm  Y: ${info.mouseWorld.y.toFixed(1)} mm`;
    return;
  }

  document.querySelectorAll('.tool-btn[data-tool]').forEach(b => {
    b.classList.toggle('active', b.dataset.tool === state.tool);
  });

  const selected = state.shapes.filter(s => state.selectedIds.has(s.id));
  const propX = document.getElementById('propX');
  const propY = document.getElementById('propY');
  const propW = document.getElementById('propW');
  const propH = document.getElementById('propH');
  const propRot = document.getElementById('propRot');

  if (selected.length === 1) {
    const s = selected[0];
    propX.value = s.x.toFixed(1);
    propY.value = s.y.toFixed(1);
    propW.value = Math.abs(s.w).toFixed(1);
    propH.value = Math.abs(s.h).toFixed(1);
    propRot.value = (s.rotation || 0).toFixed(0);
    document.getElementById('statusSel').textContent = `Seleção: ${s.type} (${s.w.toFixed(1)} × ${s.h.toFixed(1)} mm)`;
  } else if (selected.length > 1) {
    const b = getSelectionBounds(selected);
    document.getElementById('statusSel').textContent = `${selected.length} itens (${b.w.toFixed(1)} × ${b.h.toFixed(1)} mm)`;
  } else {
    propX.value = propY.value = propW.value = propH.value = propRot.value = '';
    document.getElementById('statusSel').textContent = 'Seleção: nenhuma';
  }
  renderLayers();
}

// --- LAYER ORDER & CACHE ---
document.getElementById('btnLayerUp').onclick = () => moveLayer(-1);
document.getElementById('btnLayerDown').onclick = () => moveLayer(1);
function moveLayer(dir) {
  const idx = state.layers.findIndex(l => l.id === state.activeLayer);
  const target = idx + dir;
  if (idx < 0 || target < 0 || target >= state.layers.length) return;
  const tmp = state.layers[idx];
  state.layers[idx] = state.layers[target];
  state.layers[target] = tmp;
  renderLayers();
}

document.getElementById('btnLayerCopy').onclick = () => {
  const l = state.layers.find(x => x.id === state.activeLayer);
  if (!l || l.isTool) return;
  const { id, code, color, isTool, ...params } = l;
  state.layerCache = params;
  grbl.onLog(`Parâmetros de ${l.code} copiados para cache.`);
};

document.getElementById('btnLayerPaste').onclick = () => {
  if (!state.layerCache) return;
  const l = state.layers.find(x => x.id === state.activeLayer);
  if (!l || l.isTool) return;
  Object.assign(l, state.layerCache);
  renderLayers();
};

// --- PROPERTY INPUTS ---
['propX', 'propY', 'propW', 'propH', 'propRot'].forEach(id => {
  document.getElementById(id).onchange = () => {
    if (state.selectedIds.size !== 1) return;
    const s = state.shapes.find(item => state.selectedIds.has(item.id));
    if (!s) return;
    pushHistory();
    if (id === 'propX') s.x = parseFloat(propX.value) || 0;
    if (id === 'propY') s.y = parseFloat(propY.value) || 0;
    if (id === 'propW') s.w = Math.max(0.5, parseFloat(propW.value) || 1);
    if (id === 'propH') s.h = Math.max(0.5, parseFloat(propH.value) || 1);
    if (id === 'propRot') s.rotation = parseFloat(propRot.value) || 0;
    ws.draw();
  };
});

// --- TOOLBARS & BOOLEAN / VECTOR TOOLS ---
document.querySelectorAll('.tool-btn[data-tool]').forEach(btn => {
  btn.onclick = () => {
    state.tool = btn.dataset.tool;
    onCanvasUpdate();
    ws.draw();
  };
});

document.getElementById('btnFit').onclick = () => ws.fitToBed();
document.getElementById('btnDelete').onclick = deleteSelected;

function deleteSelected() {
  if (!state.selectedIds.size) return;
  pushHistory();
  state.shapes = state.shapes.filter(s => !state.selectedIds.has(s.id));
  state.selectedIds.clear();
  onCanvasUpdate();
  ws.draw();
}

function convertSelectedToPath() {
  if (!state.selectedIds.size) return;
  pushHistory();
  state.shapes = state.shapes.map(s => state.selectedIds.has(s.id) ? convertShapeToPath(s) : s);
  state.tool = 'nodes';
  onCanvasUpdate();
  ws.draw();
}
document.getElementById('btnToPath').onclick = convertSelectedToPath;
document.getElementById('btnSideToPath').onclick = convertSelectedToPath;

document.getElementById('btnClosePath').onclick = () => {
  const sel = state.shapes.filter(s => state.selectedIds.has(s.id) && s.type === 'path');
  if (!sel.length) return alert('Selecione um Path aberto para fechar o contorno.');
  pushHistory();
  sel.forEach(s => {
    s.subpaths.forEach(sub => {
      if (sub.length >= 2) {
        const a = sub[0], b = sub[sub.length - 1];
        if (Math.hypot(a.x - b.x, a.y - b.y) > 0.05) sub.push({ ...a });
      }
    });
  });
  ws.draw();
};

const runBoolean = op => {
  const selected = state.shapes.filter(s => state.selectedIds.has(s.id) && s.type !== 'image');
  if (selected.length < 2) return alert('Selecione 2 ou mais formas vetoriais.');
  pushHistory();
  const res = booleanShapes(selected, op);
  if (!res) return alert('Operação booleana não gerou geometria.');
  state.shapes = state.shapes.filter(s => !state.selectedIds.has(s.id));
  state.shapes.push(res);
  state.selectedIds = new Set([res.id]);
  onCanvasUpdate();
  ws.draw();
};

document.getElementById('btnUnion').onclick = () => runBoolean('union');
document.getElementById('btnSubtract').onclick = () => runBoolean('subtract');
document.getElementById('btnIntersect').onclick = () => runBoolean('intersect');
document.getElementById('btnSideWeld').onclick = () => runBoolean('weld');
document.getElementById('btnSideUnion').onclick = () => runBoolean('union');
document.getElementById('btnSideSub').onclick = () => runBoolean('subtract');
document.getElementById('btnSideInter').onclick = () => runBoolean('intersect');

document.getElementById('btnFlipH').onclick = () => flipSelected(true, false);
document.getElementById('btnFlipV').onclick = () => flipSelected(false, true);
function flipSelected(fx, fy) {
  const selected = state.shapes.filter(s => state.selectedIds.has(s.id));
  if (!selected.length) return;
  pushHistory();
  selected.forEach(s => {
    const p = convertShapeToPath(s);
    p.subpaths = p.subpaths.map(sub => sub.map(pt => ({
      x: fx ? p.baseW - pt.x : pt.x,
      y: fy ? p.baseH - pt.y : pt.y
    })));
    Object.assign(s, p);
  });
  ws.draw();
}

document.getElementById('btnCenter').onclick = () => {
  const selected = state.shapes.filter(s => state.selectedIds.has(s.id));
  if (!selected.length) return;
  pushHistory();
  const b = getSelectionBounds(selected);
  const dx = state.machine.width / 2 - (b.minX + b.w / 2);
  const dy = state.machine.height / 2 - (b.minY + b.h / 2);
  selected.forEach(s => { s.x += dx; s.y += dy; });
  onCanvasUpdate();
  ws.draw();
};

function runOffsetSelected() {
  const selected = state.shapes.filter(s => state.selectedIds.has(s.id) && s.type !== 'image');
  if (!selected.length) return alert('Selecione uma forma para gerar offset.');
  const dist = parseFloat(prompt('Distância do Offset em mm (positivo = fora, negativo = dentro):', '3'));
  if (isNaN(dist) || dist === 0) return;
  pushHistory();
  selected.forEach(s => {
    if (s.type === 'rect' || s.type === 'ellipse' || s.type === 'polygon') {
      state.shapes.push({ ...s, id: genId(), x: s.x - dist, y: s.y - dist, w: Math.max(1, s.w + dist * 2), h: Math.max(1, s.h + dist * 2) });
    } else if (s.type === 'path') {
      const p = convertShapeToPath(s);
      p.id = genId();
      p.subpaths = p.subpaths.map(sub => isClosedPoly(sub) ? offsetPolyline(sub, dist) : sub);
      state.shapes.push(p);
    }
  });
  ws.draw();
}

document.getElementById('btnOffset').onclick = runOffsetSelected;
document.getElementById('btnSideOffset').onclick = runOffsetSelected;

// --- QR CODE, TRACE IMAGE, ARRAYS ---
document.getElementById('btnQR').onclick = () => {
  const txt = prompt('Texto ou URL para o QR Code (até 32 caracteres):', 'https://cortefree.local');
  if (!txt) return;
  pushHistory();
  const qr = generateQRShape(txt, state.activeLayer, 35);
  state.shapes.push(qr);
  state.selectedIds = new Set([qr.id]);
  onCanvasUpdate();
  ws.draw();
};

document.getElementById('btnTrace').onclick = () => {
  const img = state.shapes.find(s => state.selectedIds.has(s.id) && s.type === 'image');
  if (!img) return alert('Selecione uma imagem importada (PNG/JPG) primeiro.');
  document.getElementById('modalTrace').classList.add('open');
};

document.getElementById('btnRunTrace').onclick = () => {
  const img = state.shapes.find(s => state.selectedIds.has(s.id) && s.type === 'image');
  if (!img) return;
  try {
    pushHistory();
    const t = parseInt(document.getElementById('trThresh').value, 10) || 128;
    const simp = parseFloat(document.getElementById('trSimp').value) || 0.25;
    const traced = traceImageShape(img, t, simp);
    state.shapes.push(traced);
    state.selectedIds = new Set([traced.id]);
    document.getElementById('modalTrace').classList.remove('open');
    onCanvasUpdate();
    ws.draw();
  } catch (err) {
    alert(err.message);
  }
};

const openArrayModal = type => {
  if (!state.selectedIds.size) return alert('Selecione ao menos uma forma.');
  document.getElementById('arrType').value = type;
  document.getElementById('modalArray').classList.add('open');
};
document.getElementById('btnGridArr').onclick = () => openArrayModal('grid');
document.getElementById('btnCircArr').onclick = () => openArrayModal('circular');

document.getElementById('btnRunArray').onclick = () => {
  const type = document.getElementById('arrType').value;
  const cols = parseInt(document.getElementById('arrCols').value, 10) || 3;
  const rows = parseInt(document.getElementById('arrRows').value, 10) || 2;
  const gap = parseFloat(document.getElementById('arrGap').value) || 5;
  const selected = state.shapes.filter(s => state.selectedIds.has(s.id));
  if (!selected.length) return;

  pushHistory();
  const b = getSelectionBounds(selected);
  if (type === 'grid') {
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (r === 0 && c === 0) continue;
        selected.forEach(s => {
          state.shapes.push({
            ...structuredClone({ ...s, imgEl: undefined }),
            imgEl: s.imgEl,
            id: genId(),
            x: s.x + c * (b.w + gap),
            y: s.y + r * (b.h + gap)
          });
        });
      }
    }
  } else {
    const cx = b.minX + b.w / 2;
    const cy = b.minY + b.h / 2 + gap + b.h / 2;
    for (let k = 1; k < cols; k++) {
      const ang = (k / cols) * 360;
      selected.forEach(s => {
        const scx = s.x + s.w / 2;
        const scy = s.y + s.h / 2;
        const rp = rotatePoint(scx, scy, cx, cy, ang);
        state.shapes.push({
          ...structuredClone({ ...s, imgEl: undefined }),
          imgEl: s.imgEl,
          id: genId(),
          x: rp.x - s.w / 2,
          y: rp.y - s.h / 2,
          rotation: (s.rotation || 0) + ang
        });
      });
    }
  }
  document.getElementById('modalArray').classList.remove('open');
  ws.draw();
};

// --- UNDO / REDO ---
document.getElementById('btnUndo').onclick = () => {
  if (!state.history.length) return;
  state.redoStack.push(JSON.stringify({ shapes: state.shapes, layers: state.layers }));
  const prev = JSON.parse(state.history.pop());
  state.shapes = prev.shapes;
  state.layers = prev.layers;
  state.selectedIds.clear();
  onCanvasUpdate();
  ws.draw();
};

document.getElementById('btnRedo').onclick = () => {
  if (!state.redoStack.length) return;
  state.history.push(JSON.stringify({ shapes: state.shapes, layers: state.layers }));
  const next = JSON.parse(state.redoStack.pop());
  state.shapes = next.shapes;
  state.layers = next.layers;
  state.selectedIds.clear();
  onCanvasUpdate();
  ws.draw();
};

// --- IMPORT / EXPORT ---
document.getElementById('btnNew').onclick = () => {
  if (state.shapes.length && !confirm('Limpar projeto atual?')) return;
  pushHistory();
  state.shapes = [];
  state.selectedIds.clear();
  onCanvasUpdate();
  ws.draw();
};

document.getElementById('btnSave').onclick = () => {
  const data = JSON.stringify({ machine: state.machine, layers: state.layers, shapes: state.shapes }, null, 2);
  downloadFile('projeto.cfp', data, 'application/json');
};

document.getElementById('btnOpen').onclick = () => document.getElementById('fileOpenProj').click();
document.getElementById('fileOpenProj').onchange = async e => {
  const file = e.target.files[0];
  if (!file) return;
  const data = JSON.parse(await file.text());
  state.machine = { ...state.machine, ...data.machine };
  state.layers = data.layers || state.layers;
  state.shapes = data.shapes || [];
  onCanvasUpdate();
  ws.fitToBed();
};

document.getElementById('btnImport').onclick = () => document.getElementById('fileImport').click();
document.getElementById('fileImport').onchange = async e => {
  const file = e.target.files[0];
  if (!file) return;
  const ext = file.name.split('.').pop().toLowerCase();
  try {
    pushHistory();
    if (ext === 'svg') {
      const shp = parseSVG(await file.text(), state.activeLayer);
      state.shapes.push(shp);
      state.selectedIds = new Set([shp.id]);
    } else if (ext === 'dxf') {
      const shp = parseDXF(await file.text(), state.activeLayer);
      state.shapes.push(shp);
      state.selectedIds = new Set([shp.id]);
    } else {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const w = 80;
        const h = w / (img.width / img.height);
        state.layers[state.activeLayer].mode = 'image';
        const shp = { id: genId(), type: 'image', layer: state.activeLayer, x: 20, y: 20, w, h, rotation: 0, imgEl: img };
        state.shapes.push(shp);
        state.selectedIds = new Set([shp.id]);
        onCanvasUpdate();
        ws.draw();
      };
      img.src = url;
    }
    onCanvasUpdate();
    ws.draw();
  } catch (err) {
    alert('Erro ao importar: ' + err.message);
  }
  e.target.value = '';
};

document.getElementById('btnExportGcode').onclick = () => downloadFile('corte_mdf.gcode', generateJob().gcode, 'text/plain');
document.getElementById('btnExportSVG').onclick = () => downloadFile('projeto.svg', exportToSVG(state.shapes, state.layers, state.machine), 'image/svg+xml');
document.getElementById('btnExportDXF').onclick = () => downloadFile('projeto.dxf', exportToDXF(state.shapes, state.layers), 'application/dxf');

function downloadFile(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type }));
  a.download = name;
  a.click();
}

// --- CUT SETTINGS MODAL ---
function openCutModal(layerId) {
  editingLayerId = layerId;
  const l = state.layers.find(x => x.id === layerId);
  if (!l) return;
  document.getElementById('cutModalTitle').textContent = `Configurar Camada ${l.code}`;
  document.getElementById('cutMode').value = l.mode;
  document.getElementById('cutSpeed').value = l.speed;
  document.getElementById('cutMaxPwr').value = l.maxPower;
  document.getElementById('cutMinPwr').value = l.minPower;
  document.getElementById('cutPasses').value = l.passes;
  document.getElementById('cutKerf').value = l.kerf;
  document.getElementById('cutInterval').value = l.interval;
  document.getElementById('cutOverscan').value = l.overscan;
  document.getElementById('cutTabCount').value = l.tabCount || 0;
  document.getElementById('cutTabSize').value = l.tabSize || 1.5;
  document.getElementById('cutDither').value = l.dither;
  document.getElementById('cutCrossHatch').checked = l.crossHatch;
  document.getElementById('modalCut').classList.add('open');
}

document.getElementById('btnSaveCut').onclick = () => {
  const l = state.layers.find(x => x.id === editingLayerId);
  l.mode = document.getElementById('cutMode').value;
  l.speed = parseFloat(document.getElementById('cutSpeed').value) || 200;
  l.maxPower = Math.min(100, Math.max(0, parseFloat(document.getElementById('cutMaxPwr').value) || 0));
  l.minPower = Math.min(100, Math.max(0, parseFloat(document.getElementById('cutMinPwr').value) || 0));
  l.passes = Math.max(1, parseInt(document.getElementById('cutPasses').value, 10) || 1);
  l.kerf = parseFloat(document.getElementById('cutKerf').value) || 0;
  l.interval = Math.max(0.05, parseFloat(document.getElementById('cutInterval').value) || 0.1);
  l.overscan = Math.max(0, parseFloat(document.getElementById('cutOverscan').value) || 0);
  l.tabCount = Math.max(0, parseInt(document.getElementById('cutTabCount').value, 10) || 0);
  l.tabSize = Math.max(0.5, parseFloat(document.getElementById('cutTabSize').value) || 1.5);
  l.dither = document.getElementById('cutDither').value;
  l.crossHatch = document.getElementById('cutCrossHatch').checked;
  document.getElementById('modalCut').classList.remove('open');
  renderLayers();
};

// --- MATERIALS ---
document.getElementById('btnApplyMaterial').onclick = () => {
  const preset = loadMaterialPresets().find(p => p.id === document.getElementById('materialSelect').value);
  const l = state.layers.find(x => x.id === state.activeLayer);
  if (!preset || !l || l.isTool) return;
  const { id, name, ...params } = preset;
  Object.assign(l, params);
  renderLayers();
};

document.getElementById('btnSavePreset').onclick = () => {
  const name = prompt('Nome do novo preset de material:');
  if (!name) return;
  const l = state.layers.find(x => x.id === state.activeLayer);
  if (!l || l.isTool) return;
  const presets = loadMaterialPresets();
  presets.push({ id: 'custom_' + Date.now(), name, ...l });
  saveMaterialPresets(presets);
  renderMaterials();
};

// --- PREVIEW 2D ---
document.getElementById('btnPreview').onclick = openPreview;
function openPreview() {
  previewData = generateJob();
  document.getElementById('modalPreview').classList.add('open');
  const slider = document.getElementById('prevSlider');
  slider.max = previewData.previewSegments.length;
  slider.value = previewData.previewSegments.length;
  const mins = Math.floor(previewData.estSeconds / 60);
  const secs = Math.round(previewData.estSeconds % 60);
  document.getElementById('prevStats').textContent =
    `Corte: ${previewData.cutDist.toFixed(1)}mm | Rápido: ${previewData.rapidDist.toFixed(1)}mm | Tempo est.: ${mins}m ${secs}s`;
  drawPreview(previewData.previewSegments.length);
}

function drawPreview(count) {
  if (!previewData) return;
  const c = document.getElementById('previewCanvas');
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  const scale = Math.min((c.width - 40) / state.machine.width, (c.height - 40) / state.machine.height);
  const ox = (c.width - state.machine.width * scale) / 2;
  const oy = c.height - (c.height - state.machine.height * scale) / 2;
  ctx.strokeStyle = '#333';
  ctx.strokeRect(ox, oy - state.machine.height * scale, state.machine.width * scale, state.machine.height * scale);

  const segs = previewData.previewSegments;
  for (let i = 0; i < count && i < segs.length; i++) {
    const s = segs[i];
    ctx.beginPath();
    ctx.moveTo(ox + s.x1 * scale, oy - s.y1 * scale);
    ctx.lineTo(ox + s.x2 * scale, oy - s.y2 * scale);
    if (s.laser) {
      ctx.strokeStyle = '#ef4444'; ctx.lineWidth = 1.4; ctx.setLineDash([]);
    } else {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)'; ctx.lineWidth = 0.8; ctx.setLineDash([3, 3]);
    }
    ctx.stroke();
  }
  ctx.setLineDash([]);
}

document.getElementById('prevSlider').oninput = e => { prevPlaying = false; drawPreview(parseInt(e.target.value, 10)); };
document.getElementById('btnPrevPlay').onclick = () => {
  if (!previewData) return;
  const slider = document.getElementById('prevSlider');
  if (prevPlaying) { prevPlaying = false; cancelAnimationFrame(prevAnimId); return; }
  prevPlaying = true;
  if (parseInt(slider.value, 10) >= previewData.previewSegments.length) slider.value = 0;
  const step = Math.max(1, Math.ceil(previewData.previewSegments.length / 180));
  const tick = () => {
    if (!prevPlaying) return;
    const next = Math.min(previewData.previewSegments.length, parseInt(slider.value, 10) + step);
    slider.value = next;
    drawPreview(next);
    if (next < previewData.previewSegments.length) prevAnimId = requestAnimationFrame(tick);
    else prevPlaying = false;
  };
  tick();
};

// --- SIMULAÇÃO 3D ---
document.getElementById('btnSim3D').onclick = openSim3D;
function openSim3D() {
  sim3dJob = generateJob();
  const modal = document.getElementById('modalSim3D');
  modal.classList.add('open');

  const canvas = document.getElementById('sim3dCanvas');
  const slider = document.getElementById('sim3dSlider');
  const playBtn = document.getElementById('btnSim3dPlay');
  const speedSel = document.getElementById('sim3dSpeed');

  if (!sim3d) {
    sim3d = new LaserSim3D(canvas);
    sim3d.onProgress = (index, total) => {
      slider.max = total;
      slider.value = index;
    };
    sim3d.onStateChange = (isPlaying) => {
      sim3dPlaying = isPlaying;
      playBtn.textContent = isPlaying ? '⏸ Pause' : '▶ Play';
    };
  }

  sim3d.resize();
  sim3d.loadJob(sim3dJob, state.machine);
  sim3d.setSpeed(parseFloat(speedSel.value) || 1);

  const total = sim3dJob.previewSegments.length;
  slider.min = 0;
  slider.max = total;
  slider.value = 0;

  const mins = Math.floor(sim3dJob.estSeconds / 60);
  const secs = Math.round(sim3dJob.estSeconds % 60);
  document.getElementById('sim3dStats').textContent =
    `Corte: ${sim3dJob.cutDist.toFixed(1)}mm | Rápido: ${sim3dJob.rapidDist.toFixed(1)}mm | Tempo est.: ${mins}m ${secs}s`;

  if (total > 0) {
    sim3d.setProgress(0);
    sim3d.play();
  } else {
    sim3d.pause();
    playBtn.textContent = '▶ Play';
  }
}

document.getElementById('btnSim3dPlay').onclick = () => {
  if (!sim3d || !sim3dJob) return;
  if (sim3dPlaying) {
    sim3d.pause();
  } else {
    const slider = document.getElementById('sim3dSlider');
    if (parseInt(slider.value, 10) >= sim3dJob.previewSegments.length) {
      sim3d.setProgress(0);
    }
    sim3d.play();
  }
};

document.getElementById('sim3dSpeed').onchange = e => {
  if (!sim3d) return;
  sim3d.setSpeed(parseFloat(e.target.value) || 1);
};

document.getElementById('sim3dSlider').oninput = e => {
  if (!sim3d) return;
  sim3d.pause();
  sim3d.setProgress(parseInt(e.target.value, 10) || 0);
};

document.getElementById('btnSim3dReset').onclick = () => {
  if (sim3d) sim3d.resetView();
};

// --- CAMERA USB & ROTARY & DEVICE & MAT TEST ---
document.getElementById('btnCamera').onclick = () => document.getElementById('modalCamera').classList.add('open');
document.getElementById('btnCamToggle').onclick = async () => {
  state.camera.opacity = parseFloat(document.getElementById('camOpacity').value) || 0.45;
  state.camera.scale = parseFloat(document.getElementById('camScale').value) || 1;
  state.camera.offsetX = parseFloat(document.getElementById('camOffX').value) || 0;
  state.camera.offsetY = parseFloat(document.getElementById('camOffY').value) || 0;

  if (state.camera.enabled) {
    state.camera.enabled = false;
    cancelAnimationFrame(camAnimId);
    if (camStream) camStream.getTracks().forEach(t => t.stop());
    ws.draw();
    return;
  }
  try {
    camStream = await navigator.mediaDevices.getUserMedia({ video: true });
    const vid = document.getElementById('camVideo');
    vid.srcObject = camStream;
    state.camera.videoEl = vid;
    state.camera.enabled = true;
    const loop = () => {
      if (!state.camera.enabled) return;
      ws.draw();
      camAnimId = requestAnimationFrame(loop);
    };
    loop();
  } catch (err) {
    alert('Não foi possível acessar a câmera USB: ' + err.message);
  }
};

document.getElementById('btnRotary').onclick = () => {
  document.getElementById('rotEnabled').checked = state.machine.rotary.enabled;
  document.getElementById('rotDiam').value = state.machine.rotary.diameter;
  document.getElementById('modalRotary').classList.add('open');
};
document.getElementById('btnSaveRotary').onclick = () => {
  state.machine.rotary.enabled = document.getElementById('rotEnabled').checked;
  state.machine.rotary.diameter = parseFloat(document.getElementById('rotDiam').value) || 75;
  document.getElementById('modalRotary').classList.remove('open');
};

document.getElementById('btnDevice').onclick = () => {
  document.getElementById('devWidth').value = state.machine.width;
  document.getElementById('devHeight').value = state.machine.height;
  document.getElementById('devSMax').value = state.machine.sMax;
  document.getElementById('devFramePwr').value = state.machine.framePower;
  document.getElementById('modalDevice').classList.add('open');
};

document.getElementById('btnSaveDevice').onclick = () => {
  state.machine.width = parseFloat(document.getElementById('devWidth').value) || 400;
  state.machine.height = parseFloat(document.getElementById('devHeight').value) || 400;
  state.machine.sMax = parseInt(document.getElementById('devSMax').value, 10) || 1000;
  state.machine.framePower = parseFloat(document.getElementById('devFramePwr').value) || 1.5;
  document.getElementById('modalDevice').classList.remove('open');
  ws.fitToBed();
};

document.getElementById('btnMatTest').onclick = () => document.getElementById('modalMatTest').classList.add('open');
document.getElementById('btnGenMatTest').onclick = () => {
  const cols = parseInt(document.getElementById('mtCols').value, 10) || 4;
  const rows = parseInt(document.getElementById('mtRows').value, 10) || 4;
  const pMin = parseFloat(document.getElementById('mtPMin').value) || 30;
  const pMax = parseFloat(document.getElementById('mtPMax').value) || 90;
  const sMin = parseFloat(document.getElementById('mtSMin').value) || 150;
  const sMax = parseFloat(document.getElementById('mtSMax').value) || 600;

  pushHistory();
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const layerIdx = (r * cols + c) % 10;
      state.layers[layerIdx].mode = 'line';
      state.layers[layerIdx].maxPower = Math.round(pMin + (c / Math.max(1, cols - 1)) * (pMax - pMin));
      state.layers[layerIdx].speed = Math.round(sMin + (r / Math.max(1, rows - 1)) * (sMax - sMin));
      state.layers[layerIdx].passes = 1;
      state.shapes.push({ id: genId(), type: 'rect', layer: layerIdx, x: 20 + c * 18, y: 20 + r * 18, w: 14, h: 14, rotation: 0 });
    }
  }
  document.getElementById('modalMatTest').classList.remove('open');
  onCanvasUpdate();
  ws.draw();
};

// --- GRBL CONTROLS ---
grbl.onLog = msg => {
  const log = document.getElementById('consoleLog');
  log.textContent += msg + '\n';
  log.scrollTop = log.scrollHeight;
};
grbl.onStatusChange = () => {
  const badge = document.getElementById('grblBadge');
  badge.textContent = state.grbl.state;
  badge.style.color = state.grbl.connected ? 'var(--success)' : 'var(--warning)';
  document.getElementById('btnConnect').textContent = state.grbl.connected ? '🔌 Desconectar' : '🔌 Conectar USB';
  document.getElementById('statusGrbl').textContent = `MPos: ${state.grbl.mpos.x.toFixed(2)}, ${state.grbl.mpos.y.toFixed(2)}`;
  ws.draw();
};

document.getElementById('btnConnect').onclick = async () => {
  try {
    if (state.grbl.connected) await grbl.disconnect();
    else await grbl.connect(115200);
  } catch (err) { alert(err.message); }
};

document.getElementById('startFromSelect').onchange = e => {
  state.machine.startFrom = e.target.value;
  ws.draw();
};
document.getElementById('btnStart').onclick = () => {
  try { grbl.sendGCodeLines(generateJob().gcode); } catch (err) { alert(err.message); }
};
document.getElementById('btnPause').onclick = () => { if (state.grbl.paused) grbl.resume(); else grbl.pause(); };
document.getElementById('btnStop').onclick = () => grbl.stop();
document.getElementById('btnHome').onclick = () => grbl.sendCommand('$H');
document.getElementById('btnSetOrigin').onclick = () => {
  if (state.machine.startFrom === 'user') {
    state.machine.userOrigin = { x: state.grbl.mpos.x, y: state.grbl.mpos.y };
    ws.draw();
  }
  grbl.sendCommand('G92 X0 Y0');
};
document.getElementById('btnLaserTest').onclick = () => {
  const s = Math.round((state.machine.framePower / 100) * state.machine.sMax);
  grbl.sendCommand(`M3 S${s}`);
  setTimeout(() => grbl.sendCommand('M5'), 800);
};
document.getElementById('btnFrame').onclick = () => {
  const b = getSelectionBounds(state.shapes);
  if (!b) return alert('Adicione objetos na mesa para enquadrar.');
  const s = Math.round((state.machine.framePower / 100) * state.machine.sMax);
  const f = state.machine.frameSpeed || 3000;
  const gcode = [
    'G90 G21', `G0 X${b.minX.toFixed(2)} Y${b.minY.toFixed(2)}`, `M3 S${s}`,
    `G1 X${b.maxX.toFixed(2)} Y${b.minY.toFixed(2)} F${f}`,
    `G1 X${b.maxX.toFixed(2)} Y${b.maxY.toFixed(2)}`,
    `G1 X${b.minX.toFixed(2)} Y${b.maxY.toFixed(2)}`,
    `G1 X${b.minX.toFixed(2)} Y${b.minY.toFixed(2)}`, 'M5'
  ].join('\n');
  try { grbl.sendGCodeLines(gcode); } catch (err) { alert(err.message); }
};
document.querySelectorAll('[data-jog]').forEach(btn => {
  btn.onclick = () => {
    const [dx, dy] = btn.dataset.jog.split(',').map(Number);
    const step = parseFloat(document.getElementById('jogStep').value) || 10;
    grbl.jog(dx * step, dy * step);
  };
});
document.getElementById('btnSendCmd').onclick = () => {
  const inp = document.getElementById('cmdInput');
  if (!inp.value.trim()) return;
  grbl.sendCommand(inp.value);
  inp.value = '';
};

function selectAllShapes() {
  state.selectedIds.clear();
  for (const s of state.shapes) {
    const layer = state.layers[s.layer];
    if (layer && !layer.show) continue;
    state.selectedIds.add(s.id);
  }
  state.tool = 'select';
  onCanvasUpdate();
  ws.draw();
}

document.getElementById('btnSelectAll').onclick = selectAllShapes;

document.querySelectorAll('.closeModal').forEach(btn => {
  btn.onclick = () => {
    const id = btn.dataset.modal;
    document.getElementById(id).classList.remove('open');
    if (id === 'modalSim3D' && sim3d) sim3d.pause();
    if (id === 'modalPreview') { prevPlaying = false; cancelAnimationFrame(prevAnimId); }
  };
});
window.addEventListener('keydown', e => {
  if (document.activeElement.tagName === 'INPUT') return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAllShapes(); }
  if (e.key === 'Delete' || e.key === 'Backspace') deleteSelected();
  if (e.altKey && e.key.toLowerCase() === 'p') { e.preventDefault(); openPreview(); }
  if (e.key.toLowerCase() === 'f') ws.fitToBed();
});

renderPalette();
renderLayers();
renderMaterials();

// --- AI DESIGNER CHAT ---
let aiConfig = loadAIConfig();
const aiPanel = document.getElementById('aiPanel');
const aiChatList = document.getElementById('aiChatList');
const aiConfigBox = document.getElementById('aiConfigBox');

function toggleAIPanel(forceOpen) {
  const open = typeof forceOpen === 'boolean' ? forceOpen : !aiPanel.classList.contains('open');
  aiPanel.classList.toggle('open', open);
  setTimeout(() => ws.resize(), 20);
}

document.getElementById('btnToggleAI').onclick = () => toggleAIPanel();
document.getElementById('btnCloseAI').onclick = () => toggleAIPanel(false);
document.getElementById('btnAIConfig').onclick = () => {
  document.getElementById('aiProvider').value = aiConfig.provider || 'offline';
  document.getElementById('aiApiKey').value = aiConfig.apiKey || '';
  document.getElementById('aiModel').value = (!aiConfig.model || aiConfig.model === 'gemini-2.5-flash') ? 'gemini-3.5-flash-lite' : aiConfig.model;
  aiConfigBox.classList.toggle('open');
};
document.getElementById('btnSaveAICfg').onclick = () => {
  aiConfig.provider = document.getElementById('aiProvider').value;
  aiConfig.apiKey = document.getElementById('aiApiKey').value.trim();
  aiConfig.model = document.getElementById('aiModel').value.trim();
  saveAIConfig(aiConfig);
  aiConfigBox.classList.remove('open');
};

if (aiConfig.askOnStart !== false) {
  document.getElementById('modalAIWelcome').classList.add('open');
}
document.getElementById('btnWelcomeManual').onclick = () => {
  if (document.getElementById('aiWelcomeSkip').checked) {
    aiConfig.askOnStart = false;
    saveAIConfig(aiConfig);
  }
  document.getElementById('modalAIWelcome').classList.remove('open');
};
document.getElementById('btnWelcomeUseAI').onclick = () => {
  if (document.getElementById('aiWelcomeSkip').checked) {
    aiConfig.askOnStart = false;
    saveAIConfig(aiConfig);
  }
  document.getElementById('modalAIWelcome').classList.remove('open');
  toggleAIPanel(true);
};

function buildCombinedPreviewSVG(items) {
  let maxW = 260, maxH = 180;
  const parts = [];
  items.forEach(it => {
    const color = it.role === 'cut' ? '#ef4444' : it.role === 'engrave_line' ? '#3b82f6' : '#e5e7eb';
    if (it.svg) {
      const inner = it.svg.replace(/<\/?svg[^>]*>/gi, '');
      const vbMatch = it.svg.match(/viewBox="([^"]+)"/i);
      const vb = vbMatch ? vbMatch[1].split(/\s+/).map(Number) : [0, 0, it.w, it.h];
      const sx = (it.w || 100) / (vb[2] || 100);
      const sy = (it.h || 100) / (vb[3] || 100);
      parts.push(`<g transform="translate(${it.x || 0},${it.y || 0}) scale(${sx.toFixed(3)},${sy.toFixed(3)})" fill="none" stroke="${color}" stroke-width="${(1.4 / Math.min(sx, sy)).toFixed(2)}">${inner}</g>`);
    } else if (it.text) {
      parts.push(`<text x="${(it.x || 0) + (it.w || 40) / 2}" y="${(it.y || 0) + (it.h || 20) / 2}" fill="${color}" font-size="${(it.h || 18) * 0.8}" font-weight="bold" text-anchor="middle" dominant-baseline="middle">${it.text}</text>`);
    }
    maxW = Math.max(maxW, (it.x || 0) + (it.w || 50) + 20);
    maxH = Math.max(maxH, (it.y || 0) + (it.h || 50) + 20);
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${maxW} ${maxH}">${parts.join('')}</svg>`;
}

function applyAIDesignToWorkspace(design) {
  pushHistory();
  // Aplica presets automáticos nas camadas: C01 = Corte (Line), C00 = Fill, C02 = Linha
  if (design.cutPreset) {
    Object.assign(state.layers[1], { mode: 'line', output: true, ...design.cutPreset });
  }
  if (design.engraveFillPreset) {
    Object.assign(state.layers[0], { mode: 'fill', output: true, ...design.engraveFillPreset });
  }
  if (design.engraveLinePreset) {
    Object.assign(state.layers[2], { mode: 'line', output: true, ...design.engraveLinePreset });
  }

  const newIds = [];
  for (const it of design.items) {
    const layerId = it.role === 'cut' ? 1 : it.role === 'engrave_line' ? 2 : 0;
    if (it.svg) {
      try {
        const shp = parseSVG(it.svg, layerId);
        shp.x = it.x ?? 30;
        shp.y = it.y ?? 30;
        if (it.w) shp.w = it.w;
        if (it.h) shp.h = it.h;
        state.shapes.push(shp);
        newIds.push(shp.id);
      } catch (err) {
        console.warn('Item SVG ignorado:', err);
      }
    } else if (it.text) {
      const shp = {
        id: genId(),
        type: 'text',
        layer: layerId,
        x: it.x ?? 40,
        y: it.y ?? 40,
        w: it.w ?? Math.max(20, it.text.length * 10),
        h: it.h ?? 18,
        rotation: 0,
        text: it.text,
        font: 'Arial'
      };
      state.shapes.push(shp);
      newIds.push(shp.id);
    }
  }

  state.selectedIds = new Set(newIds);
  const job = generateJob();
  const mins = Math.floor(job.estSeconds / 60);
  const secs = Math.round(job.estSeconds % 60);
  onCanvasUpdate();
  ws.fitToBed();
  return `✅ Jogado na mesa! Tempo estimado: ${mins}m ${secs}s | Corte: ${job.cutDist.toFixed(0)} mm.`;
}

const aiChatHistory = [];

async function handleAISend() {
  const inp = document.getElementById('aiPromptInput');
  const promptText = inp.value.trim();
  if (!promptText) return;
  inp.value = '';

  const userDiv = document.createElement('div');
  userDiv.className = 'ai-msg user';
  userDiv.textContent = promptText;
  aiChatList.appendChild(userDiv);

  const botDiv = document.createElement('div');
  botDiv.className = 'ai-msg bot';
  botDiv.textContent = '⏳ Pensando...';
  aiChatList.appendChild(botDiv);
  aiChatList.scrollTop = aiChatList.scrollHeight;

  try {
    const design = await askAIDesigner(promptText, aiConfig, aiChatHistory);
    aiChatHistory.push({ role: 'user', content: promptText });
    aiChatHistory.push({ role: 'assistant', content: JSON.stringify(design) });
    if (aiChatHistory.length > 16) aiChatHistory.splice(0, 2);

    botDiv.textContent = design.reply;

    if (design.items && design.items.length > 0) {
      const box = document.createElement('div');
      box.className = 'ai-preview-box';
      box.innerHTML = buildCombinedPreviewSVG(design.items);

      const applyBtn = document.createElement('button');
      applyBtn.className = 'success';
      applyBtn.textContent = '⚡ Jogar na Mesa (Configurado)';
      applyBtn.onclick = () => {
        const msg = applyAIDesignToWorkspace(design);
        applyBtn.textContent = msg;
        applyBtn.disabled = true;
      };
      box.appendChild(applyBtn);
      botDiv.appendChild(box);
    }
  } catch (err) {
    botDiv.textContent = `❌ Erro na IA: ${err.message}`;
  }
  aiChatList.scrollTop = aiChatList.scrollHeight;
}

document.getElementById('btnAISend').onclick = handleAISend;

async function handleAIImage() {
  const inp = document.getElementById('aiPromptInput');
  const promptText = inp.value.trim();
  if (!promptText) return alert('Escreva o desenho/arte que você quer gerar (ex: "leao tribal", "brasao churrasco").');
  inp.value = '';

  const userDiv = document.createElement('div');
  userDiv.className = 'ai-msg user';
  userDiv.textContent = `🎨 Arte: ${promptText}`;
  aiChatList.appendChild(userDiv);

  const botDiv = document.createElement('div');
  botDiv.className = 'ai-msg bot';
  botDiv.textContent = '🎨 Gerando arte em alta definição P&B para laser...';
  aiChatList.appendChild(botDiv);
  aiChatList.scrollTop = aiChatList.scrollHeight;

  try {
    const imageUrl = await generateAIImage(promptText, aiConfig);
    botDiv.textContent = `Arte gerada para "${promptText}"! Escolha como jogar na mesa:`;

    const box = document.createElement('div');
    box.className = 'ai-preview-box';
    const imgPreview = document.createElement('img');
    imgPreview.src = imageUrl;
    imgPreview.style.cssText = 'width:100%;max-height:200px;object-fit:contain;background:#fff;border-radius:4px;';
    box.appendChild(imgPreview);

    const btnEngrave = document.createElement('button');
    btnEngrave.className = 'primary';
    btnEngrave.textContent = '🖼 Jogar p/ Gravar (Foto Jarvis MDF)';
    btnEngrave.onclick = () => {
      const img = new Image();
      img.onload = () => {
        pushHistory();
        const w = 120;
        const h = w / (img.width / img.height);
        Object.assign(state.layers[0], { mode: 'image', speed: 2200, maxPower: 55, dither: 'jarvis', interval: 0.1, output: true });
        const shp = { id: genId(), type: 'image', layer: 0, x: 40, y: 40, w, h, rotation: 0, imgEl: img };
        state.shapes.push(shp);
        state.selectedIds = new Set([shp.id]);
        onCanvasUpdate();
        ws.fitToBed();
        btnEngrave.textContent = '✅ Imagem jogada na mesa (C00 Jarvis)!';
      };
      img.src = imageUrl;
    };

    const btnVectorize = document.createElement('button');
    btnVectorize.className = 'success';
    btnVectorize.textContent = '⚡ Vetorizar e Jogar p/ Corte (MDF 3mm)';
    btnVectorize.onclick = () => {
      const img = new Image();
      img.onload = () => {
        pushHistory();
        const w = 120;
        const h = w / (img.width / img.height);
        const tempImgShape = { x: 40, y: 40, w, h, layer: 1, imgEl: img };
        const traced = traceImageShape(tempImgShape, 140, 0.25);
        Object.assign(state.layers[1], { mode: 'line', speed: 240, maxPower: 90, passes: 2, kerf: 0.1, output: true });
        state.shapes.push(traced);
        state.selectedIds = new Set([traced.id]);
        onCanvasUpdate();
        ws.fitToBed();
        btnVectorize.textContent = '✅ Vetorizado e jogado na mesa (C01 Corte)!';
      };
      img.src = imageUrl;
    };

    box.appendChild(btnEngrave);
    box.appendChild(btnVectorize);
    botDiv.appendChild(box);
  } catch (err) {
    botDiv.textContent = `❌ Erro ao gerar arte: ${err.message}`;
  }
  aiChatList.scrollTop = aiChatList.scrollHeight;
}

document.getElementById('btnAIImage').onclick = handleAIImage;
document.getElementById('aiPromptInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    handleAISend();
  }
});

// --- NOVOS BOTÕES DA GRADE ORGANIZAR ---
const centerSelected = () => document.getElementById('btnCenter').click();
document.getElementById('btnSideCenter').onclick = centerSelected;
document.getElementById('btnSideFlipH').onclick = () => flipSelected(true, false);
document.getElementById('btnSideFlipV').onclick = () => flipSelected(false, true);

document.getElementById('btnAlignLeft').onclick = () => {
  const sel = state.shapes.filter(s => state.selectedIds.has(s.id));
  if (sel.length < 2) return;
  pushHistory();
  const b = getSelectionBounds(sel);
  sel.forEach(s => { s.x -= (s.x - b.minX); });
  onCanvasUpdate(); ws.draw();
};

document.getElementById('btnAlignTop').onclick = () => {
  const sel = state.shapes.filter(s => state.selectedIds.has(s.id));
  if (sel.length < 2) return;
  pushHistory();
  const b = getSelectionBounds(sel);
  sel.forEach(s => { s.y += (b.maxY - (s.y + s.h)); });
  onCanvasUpdate(); ws.draw();
};

function toggleGroupSelected() {
  const sel = state.shapes.filter(s => state.selectedIds.has(s.id));
  if (!sel.length) return;

  const allGrouped = sel.every(s => s.groupId && s.groupId === sel[0].groupId);
  if (allGrouped) {
    pushHistory();
    sel.forEach(s => { delete s.groupId; });
    ws.draw();
    return;
  }

  // Se houver path(s) composto(s) com múltiplos subpaths internos (ex: furos, rasgos), explode em formas separadas
  const hasMultiSubpath = sel.some(s => s.type === 'path' && s.subpaths && s.subpaths.length > 1);
  if (sel.length === 1 && hasMultiSubpath) {
    pushHistory();
    const s = sel[0];
    const sx = s.baseW ? s.w / s.baseW : 1;
    const sy = s.baseH ? s.h / s.baseH : 1;
    const newShapes = [];
    for (const sub of s.subpaths) {
      if (sub.length < 2) continue;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const worldPts = sub.map(pt => {
        const px = s.x + pt.x * sx;
        const py = s.y + pt.y * sy;
        if (px < minX) minX = px; if (py < minY) minY = py;
        if (px > maxX) maxX = px; if (py > maxY) maxY = py;
        return { x: px, y: py };
      });
      const nw = Math.max(0.5, maxX - minX);
      const nh = Math.max(0.5, maxY - minY);
      newShapes.push({
        id: genId(),
        type: 'path',
        layer: s.layer,
        x: minX,
        y: minY,
        w: nw,
        h: nh,
        baseW: nw,
        baseH: nh,
        rotation: s.rotation || 0,
        subpaths: [worldPts.map(p => ({ x: p.x - minX, y: p.y - minY }))]
      });
    }
    state.shapes = state.shapes.filter(item => item.id !== s.id);
    state.shapes.push(...newShapes);
    state.selectedIds = new Set(newShapes.map(n => n.id));
    onCanvasUpdate();
    ws.draw();
    return;
  }

  if (sel.length < 2) return;
  pushHistory();
  const gid = 'grp_' + Date.now();
  sel.forEach(s => { s.groupId = gid; });
  ws.draw();
}
document.getElementById('btnGroup').onclick = toggleGroupSelected;

document.getElementById('btnNest').onclick = () => {
  const target = state.selectedIds.size > 0
    ? state.shapes.filter(s => state.selectedIds.has(s.id))
    : state.shapes;
  if (!target.length) return;
  pushHistory();
  nestShapesOnBed(target, state.machine.width, state.machine.height, 4);
  onCanvasUpdate();
  ws.draw();
};

window.addEventListener('keydown', e => {
  if (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA') return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') { e.preventDefault(); toggleGroupSelected(); }
});

// --- PONTE DIRETA ANTIGRAVITY / MCP <-> CORTEFREE (Local e Render) ---
document.getElementById('btnCopyMCP').onclick = () => {
  const mcpUrl = `${location.origin}/mcp`;
  navigator.clipboard?.writeText(mcpUrl).catch(() => {});
  alert(`Ponte MCP ativa!\n\nURL MCP copiada:\n${mcpUrl}\n\nPara usar comigo (Cook45/Antigravity), basta deixar o CorteFree aberto e me pedir a peça aqui no chat!`);
};

setInterval(async () => {
  try {
    const r = await fetch('/api/bridge/poll');
    if (!r.ok) return;
    const data = await r.json();
    if (data.items && data.items.length > 0) {
      for (const cmd of data.items) {
        if (cmd.action === 'clear') {
          pushHistory();
          state.shapes = [];
          state.selectedIds.clear();
          onCanvasUpdate();
          ws.draw();
        } else if (cmd.action === 'apply_design' && cmd.design) {
          applyAIDesignToWorkspace(cmd.design);
        }
      }
      fetch('/api/bridge/state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          shapesCount: state.shapes.length,
          machine: state.machine,
          shapes: state.shapes.map(s => ({ id: s.id, type: s.type, layer: s.layer, x: s.x, y: s.y, w: s.w, h: s.h }))
        })
      }).catch(() => {});
    }
  } catch {}
}, 1500);
