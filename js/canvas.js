import { state, genId, pushHistory } from './state.js';
import { getShapeBounds, getSelectionBounds, shapeToPolylines, filletCornerInSubpath, rotatePoint } from './geometry.js';
import { convertShapeToPath, chamferCornerInSubpath } from './vector_ops.js';
import { grbl } from './grbl.js';

export class WorkspaceCanvas {
  constructor(canvasEl, onUpdate) {
    this.canvas = canvasEl;
    this.ctx = canvasEl.getContext('2d');
    this.onUpdate = onUpdate;
    this.dragging = null; // 'pan' | 'move' | 'create' | 'node' | 'marquee' | 'measure'
    this.dragStart = { x: 0, y: 0 };
    this.tempShape = null;
    this.marqueeBox = null;
    this.penPoints = null;
    this.penCursor = null;
    this.measureLine = null;
    this.spaceDown = false;
    this.selectedNode = null; // { shapeId, subIdx, ptIdx }

    this.bindEvents();
    this.resize();
  }

  resize() {
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = rect.width * dpr;
    this.canvas.height = rect.height * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }

  screenToWorld(sx, sy) {
    const h = this.canvas.clientHeight;
    return {
      x: (sx - state.view.panX) / state.view.zoom,
      y: (h - state.view.panY - sy) / state.view.zoom
    };
  }

  worldToScreen(wx, wy) {
    const h = this.canvas.clientHeight;
    return {
      x: state.view.panX + wx * state.view.zoom,
      y: h - state.view.panY - wy * state.view.zoom
    };
  }

  fitToBed() {
    const cw = this.canvas.clientWidth;
    const ch = this.canvas.clientHeight;
    const pad = 40;
    const zx = (cw - pad * 2) / state.machine.width;
    const zy = (ch - pad * 2) / state.machine.height;
    state.view.zoom = Math.min(zx, zy);
    state.view.panX = (cw - state.machine.width * state.view.zoom) / 2;
    state.view.panY = (ch - state.machine.height * state.view.zoom) / 2;
    this.draw();
  }

  bindEvents() {
    window.addEventListener('resize', () => this.resize());

    window.addEventListener('keydown', e => {
      if (document.activeElement.tagName === 'INPUT') return;
      if (e.code === 'Space') {
        this.spaceDown = true;
        this.canvas.style.cursor = 'grab';
      }
      if (state.tool === 'nodes' && this.selectedNode) {
        if (e.key.toLowerCase() === 'd') { e.preventDefault(); this.deleteSelectedNode(); }
        if (e.key.toLowerCase() === 'i') { e.preventDefault(); this.insertNodeAfter(); }
        if (e.key.toLowerCase() === 'b') { e.preventDefault(); this.breakAtNode(); }
      }
    });

    window.addEventListener('keyup', e => {
      if (e.code === 'Space') {
        this.spaceDown = false;
        this.canvas.style.cursor = state.tool === 'select' ? 'default' : 'crosshair';
      }
    });

    this.canvas.addEventListener('wheel', e => {
      e.preventDefault();
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const before = this.screenToWorld(sx, sy);
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      state.view.zoom = Math.max(0.2, Math.min(25, state.view.zoom * factor));
      const after = this.worldToScreen(before.x, before.y);
      state.view.panX += sx - after.x;
      state.view.panY -= sy - after.y;
      this.draw();
    }, { passive: false });

    this.canvas.addEventListener('mousedown', e => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const w = this.screenToWorld(sx, sy);

      if (e.button === 1 || this.spaceDown) {
        this.dragging = 'pan';
        this.dragStart = { x: sx, y: sy, panX: state.view.panX, panY: state.view.panY };
        return;
      }
      if (e.button !== 0) return;

      if (state.tool === 'nodes') {
        const hitNode = this.hitTestNode(w.x, w.y);
        if (hitNode) {
          this.selectedNode = hitNode;
          this.dragging = 'node';
          pushHistory();
          this.draw();
          return;
        }
        const hit = this.hitTest(w.x, w.y);
        if (hit) {
          state.selectedIds = new Set([hit.id]);
          this.selectedNode = null;
          this.onUpdate();
          this.draw();
        }
        return;
      }

      if (state.tool === 'pen') {
        if (!this.penPoints) {
          this.penPoints = [{ x: w.x, y: w.y }];
        } else {
          const first = this.penPoints[0];
          const closeTol = 8 / state.view.zoom;
          if (this.penPoints.length >= 3 && Math.hypot(w.x - first.x, w.y - first.y) <= closeTol) {
            this.penPoints.push({ ...first });
            this.finishPen();
            return;
          }
          this.penPoints.push({ x: w.x, y: w.y });
        }
        this.draw();
        return;
      }

      if (state.tool === 'measure') {
        this.dragging = 'measure';
        this.measureLine = { x1: w.x, y1: w.y, x2: w.x, y2: w.y };
        this.draw();
        return;
      }

      if (state.tool === 'locate') {
        const tx = Math.max(0, Math.min(state.machine.width, w.x));
        const ty = Math.max(0, Math.min(state.machine.height, w.y));
        if (state.grbl.connected) {
          grbl.sendCommand(`G90 G0 X${tx.toFixed(2)} Y${ty.toFixed(2)}`);
        } else {
          grbl.onLog(`Posicionar Laser: X${tx.toFixed(1)} Y${ty.toFixed(1)} (conecte USB p/ mover)`);
        }
        return;
      }

      if (state.tool === 'tabs') {
        const hit = this.hitTest(w.x, w.y);
        if (hit) {
          pushHistory();
          hit.manualTabs = hit.manualTabs || [];
          const tol = 6 / state.view.zoom;
          const existingIdx = hit.manualTabs.findIndex(t => Math.hypot(t.x - w.x, t.y - w.y) <= tol);
          if (existingIdx >= 0) hit.manualTabs.splice(existingIdx, 1);
          else hit.manualTabs.push({ x: w.x, y: w.y });
          this.draw();
        }
        return;
      }

      if (state.tool === 'startpoint') {
        let hit = this.hitTest(w.x, w.y);
        if (hit && hit.type !== 'path') {
          pushHistory();
          const p = convertShapeToPath(hit);
          const idx = state.shapes.findIndex(s => s.id === hit.id);
          state.shapes[idx] = p;
          state.selectedIds = new Set([p.id]);
          hit = p;
        }
        const hn = this.hitTestNode(w.x, w.y, true);
        if (hn) {
          const s = state.shapes.find(item => item.id === hn.shapeId);
          const sub = s.subpaths[hn.subIdx];
          if (sub.length >= 3) {
            pushHistory();
            const closed = Math.hypot(sub[0].x - sub[sub.length - 1].x, sub[0].y - sub[sub.length - 1].y) < 0.05;
            const open = closed ? sub.slice(0, -1) : [...sub];
            const rot = [...open.slice(hn.ptIdx), ...open.slice(0, hn.ptIdx)];
            if (closed) rot.push({ ...rot[0] });
            s.subpaths[hn.subIdx] = rot;
            this.draw();
          }
        }
        return;
      }

      if (state.tool === 'fillet') {
        const rad = parseFloat(document.getElementById('filletRadius')?.value) || 10;
        const hn = this.hitTestNode(w.x, w.y, true);
        if (hn) {
          const s = state.shapes.find(item => item.id === hn.shapeId);
          if (s && s.type === 'path') {
            pushHistory();
            s.subpaths[hn.subIdx] = filletCornerInSubpath(s.subpaths[hn.subIdx], hn.ptIdx, rad);
            this.draw();
          }
          return;
        }
        const hit = this.hitTest(w.x, w.y);
        if (hit && hit.type === 'rect') {
          pushHistory();
          hit.cornerRadius = hit.cornerRadius ? 0 : rad;
          state.selectedIds = new Set([hit.id]);
          this.draw();
        }
        return;
      }

      if (state.tool === 'chamfer') {
        const rad = parseFloat(document.getElementById('filletRadius')?.value) || 10;
        let hn = this.hitTestNode(w.x, w.y, true);
        if (!hn) {
          const hit = this.hitTest(w.x, w.y);
          if (hit && hit.type !== 'path' && hit.type !== 'image') {
            pushHistory();
            const p = convertShapeToPath(hit);
            const idx = state.shapes.findIndex(s => s.id === hit.id);
            state.shapes[idx] = p;
            state.selectedIds = new Set([p.id]);
            hn = this.hitTestNode(w.x, w.y, true);
          }
        }
        if (hn) {
          const s = state.shapes.find(item => item.id === hn.shapeId);
          if (s && s.type === 'path') {
            pushHistory();
            s.subpaths[hn.subIdx] = chamferCornerInSubpath(s.subpaths[hn.subIdx], hn.ptIdx, rad);
            this.draw();
          }
        }
        return;
      }

      if (state.tool === 'select') {
        const handle = this.hitTestHandle(sx, sy);
        if (handle) {
          const selected = state.shapes.filter(s => state.selectedIds.has(s.id));
          const b = getSelectionBounds(selected);
          this.dragging = handle.startsWith('rot') ? 'rotate' : 'resize';
          this.dragStart = {
            handle,
            x: w.x,
            y: w.y,
            bounds: b,
            cx: b.minX + b.w / 2,
            cy: b.minY + b.h / 2,
            orig: selected.map(s => ({
              id: s.id, x: s.x, y: s.y, w: s.w, h: s.h,
              scx: s.x + s.w / 2, scy: s.y + s.h / 2,
              rotation: s.rotation || 0
            }))
          };
          return;
        }

        const hit = this.hitTest(w.x, w.y);
        if (hit) {
          if (!e.shiftKey && !state.selectedIds.has(hit.id)) {
            state.selectedIds.clear();
          }
          if (hit.groupId) {
            state.shapes.filter(s => s.groupId === hit.groupId).forEach(s => state.selectedIds.add(s.id));
          } else {
            state.selectedIds.add(hit.id);
          }
          this.dragging = 'move';
          this.dragStart = {
            x: w.x,
            y: w.y,
            orig: state.shapes.filter(s => state.selectedIds.has(s.id)).map(s => ({ id: s.id, x: s.x, y: s.y }))
          };
        } else {
          if (!e.shiftKey) state.selectedIds.clear();
          this.dragging = 'marquee';
          this.marqueeBox = { x1: w.x, y1: w.y, x2: w.x, y2: w.y, additive: e.shiftKey };
        }
        this.onUpdate();
        this.draw();
      } else if (state.tool === 'text') {
        this.openInlineTextEditor(sx, sy, w.x, w.y);
      } else {
        this.dragging = 'create';
        this.dragStart = { x: w.x, y: w.y };
        this.tempShape = {
          id: genId(),
          type: state.tool,
          layer: state.activeLayer,
          x: w.x,
          y: w.y,
          w: 0,
          h: 0,
          rotation: 0
        };
      }
    });

    window.addEventListener('mousemove', e => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const w = this.screenToWorld(sx, sy);

      if (e.target === this.canvas) this.onUpdate({ mouseWorld: w });

      if (state.tool === 'pen' && this.penPoints) {
        this.penCursor = w;
        this.draw();
        return;
      }

      if (!this.dragging) {
        if (state.tool === 'select' && !this.spaceDown) {
          const h = this.hitTestHandle(sx, sy);
          const cursors = { nw: 'nwse-resize', se: 'nwse-resize', ne: 'nesw-resize', sw: 'nesw-resize', n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize' };
          this.canvas.style.cursor = h ? (h.startsWith('rot') ? 'grab' : cursors[h]) : 'default';
        }
        return;
      }

      if (this.dragging === 'resize') {
        const { handle, bounds, orig } = this.dragStart;
        const bW = Math.max(0.5, bounds.w);
        const bH = Math.max(0.5, bounds.h);
        let nMinX = bounds.minX, nMaxX = bounds.maxX, nMinY = bounds.minY, nMaxY = bounds.maxY;

        if (handle.includes('w')) nMinX = Math.min(bounds.maxX - 1, w.x);
        if (handle.includes('e')) nMaxX = Math.max(bounds.minX + 1, w.x);
        if (handle.includes('s')) nMinY = Math.min(bounds.maxY - 1, w.y);
        if (handle.includes('n')) nMaxY = Math.max(bounds.minY + 1, w.y);

        // Nos 4 cantos, mantém proporção igual ao LightBurn (a menos que segure Shift)
        const isCorner = handle.length === 2;
        if (isCorner && !e.shiftKey) {
          const sxR = (nMaxX - nMinX) / bW;
          const syR = (nMaxY - nMinY) / bH;
          const uni = Math.max(sxR, syR);
          if (handle.includes('w')) nMinX = bounds.maxX - bW * uni; else nMaxX = bounds.minX + bW * uni;
          if (handle.includes('s')) nMinY = bounds.maxY - bH * uni; else nMaxY = bounds.minY + bH * uni;
        }

        const scaleX = (nMaxX - nMinX) / bW;
        const scaleY = (nMaxY - nMinY) / bH;
        for (const o of orig) {
          const s = state.shapes.find(item => item.id === o.id);
          if (!s) continue;
          s.x = Math.round((nMinX + (o.x - bounds.minX) * scaleX) * 10) / 10;
          s.y = Math.round((nMinY + (o.y - bounds.minY) * scaleY) * 10) / 10;
          s.w = Math.round(o.w * scaleX * 10) / 10;
          s.h = Math.round(o.h * scaleY * 10) / 10;
        }
        this.onUpdate();
        this.draw();
        return;
      }

      if (this.dragging === 'rotate') {
        const { cx, cy, orig } = this.dragStart;
        const startAng = Math.atan2(this.dragStart.y - cy, this.dragStart.x - cx);
        const curAng = Math.atan2(w.y - cy, w.x - cx);
        let deltaDeg = ((curAng - startAng) * 180) / Math.PI;
        if (e.shiftKey) deltaDeg = Math.round(deltaDeg / 15) * 15;
        for (const o of orig) {
          const s = state.shapes.find(item => item.id === o.id);
          if (s) {
            s.rotation = Math.round(o.rotation + deltaDeg);
            const nc = rotatePoint(o.scx, o.scy, cx, cy, deltaDeg);
            s.x = Math.round((nc.x - s.w / 2) * 10) / 10;
            s.y = Math.round((nc.y - s.h / 2) * 10) / 10;
          }
        }
        this.onUpdate();
        this.draw();
        return;
      }

      if (this.dragging === 'measure' && this.measureLine) {
        this.measureLine.x2 = w.x;
        this.measureLine.y2 = w.y;
        this.draw();
        return;
      }

      if (this.dragging === 'pan') {
        state.view.panX = this.dragStart.panX + (sx - this.dragStart.x);
        state.view.panY = this.dragStart.panY - (sy - this.dragStart.y);
        this.draw();
      } else if (this.dragging === 'node' && this.selectedNode) {
        const s = state.shapes.find(item => item.id === this.selectedNode.shapeId);
        if (s && s.type === 'path') {
          const sxScale = s.baseW ? s.w / s.baseW : 1;
          const syScale = s.baseH ? s.h / s.baseH : 1;
          const pt = s.subpaths[this.selectedNode.subIdx][this.selectedNode.ptIdx];
          pt.x = (w.x - s.x) / sxScale;
          pt.y = (w.y - s.y) / syScale;
          this.draw();
        }
      } else if (this.dragging === 'move') {
        const dx = w.x - this.dragStart.x;
        const dy = w.y - this.dragStart.y;
        for (const orig of this.dragStart.orig) {
          const s = state.shapes.find(item => item.id === orig.id);
          if (s) {
            s.x = Math.round((orig.x + dx) * 10) / 10;
            s.y = Math.round((orig.y + dy) * 10) / 10;
          }
        }
        this.onUpdate();
        this.draw();
      } else if (this.dragging === 'marquee' && this.marqueeBox) {
        this.marqueeBox.x2 = w.x;
        this.marqueeBox.y2 = w.y;
        this.draw();
      } else if (this.dragging === 'create' && this.tempShape) {
        if (this.tempShape.type === 'line') {
          this.tempShape.w = w.x - this.dragStart.x;
          this.tempShape.h = w.y - this.dragStart.y;
        } else {
          this.tempShape.x = Math.min(this.dragStart.x, w.x);
          this.tempShape.y = Math.min(this.dragStart.y, w.y);
          this.tempShape.w = Math.abs(w.x - this.dragStart.x);
          this.tempShape.h = Math.abs(w.y - this.dragStart.y);
        }
        this.draw();
      }
    });

    window.addEventListener('mouseup', () => {
      if (this.dragging === 'create' && this.tempShape) {
        if (Math.hypot(this.tempShape.w, this.tempShape.h) > 1) {
          pushHistory();
          state.shapes.push(this.tempShape);
          state.selectedIds = new Set([this.tempShape.id]);
        }
        this.tempShape = null;
        this.onUpdate();
      } else if (this.dragging === 'marquee' && this.marqueeBox) {
        const minX = Math.min(this.marqueeBox.x1, this.marqueeBox.x2);
        const maxX = Math.max(this.marqueeBox.x1, this.marqueeBox.x2);
        const minY = Math.min(this.marqueeBox.y1, this.marqueeBox.y2);
        const maxY = Math.max(this.marqueeBox.y1, this.marqueeBox.y2);
        const crossing = this.marqueeBox.x2 < this.marqueeBox.x1; // Dir->Esq = verde (toca), Esq->Dir = azul (100% dentro)
        if (Math.hypot(maxX - minX, maxY - minY) > 1) {
          for (const s of state.shapes) {
            const layer = state.layers[s.layer];
            if (layer && !layer.show) continue;
            const b = getShapeBounds(s);
            const match = crossing
              ? !(b.maxX < minX || b.minX > maxX || b.maxY < minY || b.minY > maxY)
              : (b.minX >= minX && b.maxX <= maxX && b.minY >= minY && b.maxY <= maxY);
            if (match) state.selectedIds.add(s.id);
          }
        }
        this.marqueeBox = null;
        this.onUpdate();
      } else if (this.dragging === 'measure') {
        this.dragging = null;
        return;
      } else if (this.dragging === 'move' || this.dragging === 'resize' || this.dragging === 'rotate') {
        pushHistory();
      }
      this.dragging = null;
      this.draw();
    });

    this.canvas.addEventListener('dblclick', () => {
      if (state.tool === 'pen' && this.penPoints) this.finishPen();
    });

    window.addEventListener('keydown', e => {
      if (state.tool === 'pen' && this.penPoints && e.key === 'Enter') {
        e.preventDefault();
        this.finishPen();
        return;
      }
      if (e.key === 'Escape' && document.activeElement.tagName !== 'INPUT') {
        this.penPoints = null;
        this.penCursor = null;
        this.measureLine = null;
        state.tool = 'select';
        this.onUpdate();
        this.draw();
      }
    });
  }

  openInlineTextEditor(sx, sy, wx, wy) {
    const existing = this.canvas.parentElement.querySelector('.inline-text-input');
    if (existing) existing.remove();

    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'inline-text-input';
    inp.placeholder = 'Digite aqui...';
    const fontSizePx = Math.max(14, Math.round(18 * state.view.zoom * 0.8));
    Object.assign(inp.style, {
      position: 'absolute',
      left: `${sx}px`,
      top: `${Math.max(4, sy - fontSizePx)}px`,
      fontSize: `${fontSizePx}px`,
      fontWeight: 'bold',
      fontFamily: 'Arial, sans-serif',
      background: 'rgba(24, 26, 31, 0.85)',
      color: '#e5e7eb',
      border: '1px dashed #3b82f6',
      outline: 'none',
      padding: '2px 6px',
      minWidth: '120px',
      zIndex: 50
    });

    this.canvas.parentElement.appendChild(inp);
    setTimeout(() => inp.focus(), 0);

    let committed = false;
    const commit = save => {
      if (committed) return;
      committed = true;
      const txt = inp.value.trim();
      inp.remove();
      if (!save || !txt) return;

      const hMm = 18;
      this.ctx.save();
      this.ctx.font = `bold ${hMm * 6 * 0.8}px Arial`;
      const wMm = Math.max(10, Math.ceil(this.ctx.measureText(txt).width / 6) + 2);
      this.ctx.restore();

      pushHistory();
      const shp = {
        id: genId(),
        type: 'text',
        layer: state.activeLayer,
        x: Math.round(wx * 10) / 10,
        y: Math.round(wy * 10) / 10,
        w: wMm,
        h: hMm,
        rotation: 0,
        text: txt,
        font: 'Arial'
      };
      state.shapes.push(shp);
      state.selectedIds = new Set([shp.id]);
      this.onUpdate();
      this.draw();
    };

    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); commit(true); }
      if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    });
    inp.addEventListener('blur', () => commit(true));
  }

  finishPen() {
    if (!this.penPoints || this.penPoints.length < 2) {
      this.penPoints = null; this.penCursor = null;
      return;
    }
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of this.penPoints) {
      if (p.x < minX) minX = p.x; if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x; if (p.y > maxY) maxY = p.y;
    }
    const w = Math.max(0.5, maxX - minX);
    const h = Math.max(0.5, maxY - minY);
    pushHistory();
    const shp = {
      id: genId(),
      type: 'path',
      layer: state.activeLayer,
      x: minX, y: minY, w, h, baseW: w, baseH: h, rotation: 0,
      subpaths: [this.penPoints.map(p => ({ x: p.x - minX, y: p.y - minY }))]
    };
    state.shapes.push(shp);
    state.selectedIds = new Set([shp.id]);
    this.penPoints = null;
    this.penCursor = null;
    this.onUpdate();
    this.draw();
  }

  getSelectionHandles() {
    if (!state.selectedIds.size) return null;
    const selected = state.shapes.filter(s => state.selectedIds.has(s.id));
    if (!selected.length) return null;
    const b = getSelectionBounds(selected);
    const tl = this.worldToScreen(b.minX, b.maxY);
    const br = this.worldToScreen(b.maxX, b.minY);
    const x1 = tl.x - 2, y1 = tl.y - 2, x2 = br.x + 2, y2 = br.y + 2;
    const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    return {
      box: { x1, y1, x2, y2 },
      pts: {
        nw: { x: x1, y: y1 }, n: { x: mx, y: y1 }, ne: { x: x2, y: y1 },
        e: { x: x2, y: my }, se: { x: x2, y: y2 }, s: { x: mx, y: y2 },
        sw: { x: x1, y: y2 }, w: { x: x1, y: my },
        rot: { x: mx, y: y1 - 18 },
        rot_nw: { x: x1 - 13, y: y1 - 13 },
        rot_ne: { x: x2 + 13, y: y1 - 13 },
        rot_se: { x: x2 + 13, y: y2 + 13 },
        rot_sw: { x: x1 - 13, y: y2 + 13 }
      }
    };
  }

  hitTestHandle(sx, sy) {
    const h = this.getSelectionHandles();
    if (!h) return null;
    for (const [key, pt] of Object.entries(h.pts)) {
      if (Math.hypot(sx - pt.x, sy - pt.y) <= 7) return key;
    }
    return null;
  }

  hitTestNode(wx, wy, anyShape = false) {
    const tol = 7 / state.view.zoom;
    for (const s of state.shapes) {
      if ((!anyShape && !state.selectedIds.has(s.id)) || s.type !== 'path') continue;
      const sx = s.baseW ? s.w / s.baseW : 1;
      const sy = s.baseH ? s.h / s.baseH : 1;
      for (let si = 0; si < s.subpaths.length; si++) {
        const sub = s.subpaths[si];
        for (let pi = 0; pi < sub.length; pi++) {
          const px = s.x + sub[pi].x * sx;
          const py = s.y + sub[pi].y * sy;
          if (Math.hypot(px - wx, py - wy) <= tol) {
            return { shapeId: s.id, subIdx: si, ptIdx: pi };
          }
        }
      }
    }
    return null;
  }

  deleteSelectedNode() {
    const s = state.shapes.find(item => item.id === this.selectedNode.shapeId);
    if (!s || s.type !== 'path') return;
    const sub = s.subpaths[this.selectedNode.subIdx];
    if (sub.length <= 2) return;
    pushHistory();
    sub.splice(this.selectedNode.ptIdx, 1);
    this.selectedNode = null;
    this.draw();
  }

  insertNodeAfter() {
    const s = state.shapes.find(item => item.id === this.selectedNode.shapeId);
    if (!s || s.type !== 'path') return;
    const sub = s.subpaths[this.selectedNode.subIdx];
    const i = this.selectedNode.ptIdx;
    const next = sub[(i + 1) % sub.length];
    pushHistory();
    sub.splice(i + 1, 0, { x: (sub[i].x + next.x) / 2, y: (sub[i].y + next.y) / 2 });
    this.draw();
  }

  breakAtNode() {
    const s = state.shapes.find(item => item.id === this.selectedNode.shapeId);
    if (!s || s.type !== 'path') return;
    const sub = s.subpaths[this.selectedNode.subIdx];
    const i = this.selectedNode.ptIdx;
    if (i <= 0 || i >= sub.length - 1) return;
    pushHistory();
    const part1 = sub.slice(0, i + 1);
    const part2 = sub.slice(i);
    s.subpaths.splice(this.selectedNode.subIdx, 1, part1, part2);
    this.selectedNode = null;
    this.draw();
  }

  hitTest(wx, wy) {
    const tol = 6 / state.view.zoom;
    for (let i = state.shapes.length - 1; i >= 0; i--) {
      const s = state.shapes[i];
      const layer = state.layers[s.layer];
      if (layer && !layer.show) continue;
      const b = getShapeBounds(s);
      if (wx < b.minX - tol || wx > b.maxX + tol || wy < b.minY - tol || wy > b.maxY + tol) continue;

      if (s.type === 'image' || s.type === 'text') return s;

      // Para vetores, exige clique próximo à linha/contorno para não bloquear a caixa de seleção no vazio interno
      const polys = shapeToPolylines(s);
      for (const poly of polys) {
        for (let k = 0; k < poly.length - 1; k++) {
          if (pointToSegmentDist(wx, wy, poly[k].x, poly[k].y, poly[k + 1].x, poly[k + 1].y) <= tol) {
            return s;
          }
        }
      }
    }
    return null;
  }

  draw() {
    const ctx = this.ctx;
    const cw = this.canvas.clientWidth;
    const ch = this.canvas.clientHeight;
    ctx.clearRect(0, 0, cw, ch);

    const p0 = this.worldToScreen(0, 0);
    const p1 = this.worldToScreen(state.machine.width, state.machine.height);
    const bedX = p0.x;
    const bedY = p1.y;
    const bedW = p1.x - p0.x;
    const bedH = p0.y - p1.y;

    ctx.fillStyle = '#1b1e24';
    ctx.fillRect(bedX, bedY, bedW, bedH);

    // Câmera USB de fundo (alinhamento visual na mesa)
    if (state.camera.enabled && state.camera.videoEl && state.camera.videoEl.readyState >= 2) {
      ctx.save();
      ctx.globalAlpha = state.camera.opacity;
      ctx.drawImage(
        state.camera.videoEl,
        bedX + state.camera.offsetX * state.view.zoom,
        bedY + state.camera.offsetY * state.view.zoom,
        bedW * state.camera.scale,
        bedH * state.camera.scale
      );
      ctx.restore();
    }

    const step = state.view.zoom < 0.7 ? 50 : 10;
    ctx.lineWidth = 1;
    for (let x = 0; x <= state.machine.width; x += step) {
      const sx = this.worldToScreen(x, 0).x;
      ctx.strokeStyle = x % 50 === 0 ? '#2c323d' : '#22262e';
      ctx.beginPath(); ctx.moveTo(sx, bedY); ctx.lineTo(sx, bedY + bedH); ctx.stroke();
    }
    for (let y = 0; y <= state.machine.height; y += step) {
      const sy = this.worldToScreen(0, y).y;
      ctx.strokeStyle = y % 50 === 0 ? '#2c323d' : '#22262e';
      ctx.beginPath(); ctx.moveTo(bedX, sy); ctx.lineTo(bedX + bedW, sy); ctx.stroke();
    }

    ctx.strokeStyle = '#4b5563';
    ctx.strokeRect(bedX, bedY, bedW, bedH);
    ctx.fillStyle = '#ef4444';
    ctx.beginPath(); ctx.arc(p0.x, p0.y, 4, 0, Math.PI * 2); ctx.fill();

    // Desenha User Origin se selecionado
    if (state.machine.startFrom === 'user') {
      const uo = this.worldToScreen(state.machine.userOrigin.x, state.machine.userOrigin.y);
      ctx.fillStyle = '#f59e0b';
      ctx.beginPath(); ctx.arc(uo.x, uo.y, 5, 0, Math.PI * 2); ctx.fill();
    }

    const allShapes = this.tempShape ? [...state.shapes, this.tempShape] : state.shapes;
    for (const s of allShapes) {
      const layer = state.layers[s.layer] || state.layers[0];
      if (!layer.show) continue;
      const selected = state.selectedIds.has(s.id);

      if (s.type === 'image' && s.imgEl) {
        const tl = this.worldToScreen(s.x, s.y + s.h);
        const br = this.worldToScreen(s.x + s.w, s.y);
        const iw = br.x - tl.x;
        const ih = br.y - tl.y;
        ctx.save();
        ctx.translate(tl.x + iw / 2, tl.y + ih / 2);
        if (s.rotation) ctx.rotate((-s.rotation * Math.PI) / 180);
        ctx.drawImage(s.imgEl, -iw / 2, -ih / 2, iw, ih);
        ctx.restore();
      } else if (s.type === 'text') {
        const center = this.worldToScreen(s.x + s.w / 2, s.y + s.h / 2);
        const hPx = s.h * state.view.zoom;
        const wPx = s.w * state.view.zoom;
        ctx.save();
        ctx.translate(center.x, center.y);
        if (s.rotation) ctx.rotate((-s.rotation * Math.PI) / 180);
        ctx.fillStyle = layer.color === '#000000' ? '#e5e7eb' : layer.color;
        ctx.font = `bold ${Math.max(8, Math.round(hPx * 0.8))}px ${s.font || 'Arial'}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(s.text || '', 0, 0, Math.max(10, wPx));
        ctx.restore();
      } else {
        const polys = shapeToPolylines(s);
        ctx.save();
        ctx.strokeStyle = layer.color === '#000000' ? '#e5e7eb' : layer.color;
        ctx.lineWidth = selected ? 2 : 1.3;
        if (layer.isTool) ctx.setLineDash([5, 4]);
        for (const poly of polys) {
          ctx.beginPath();
          poly.forEach((pt, idx) => {
            const sp = this.worldToScreen(pt.x, pt.y);
            if (idx === 0) ctx.moveTo(sp.x, sp.y);
            else ctx.lineTo(sp.x, sp.y);
          });
          ctx.stroke();
        }
        ctx.restore();
      }

      if (selected) {
        const b = getShapeBounds(s);
        const tl = this.worldToScreen(b.minX, b.maxY);
        const br = this.worldToScreen(b.maxX, b.minY);
        ctx.save();
        ctx.strokeStyle = '#3b82f6';
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1.2;
        ctx.strokeRect(tl.x - 2, tl.y - 2, br.x - tl.x + 4, br.y - tl.y + 4);
        ctx.restore();

        // Desenha nós se ferramenta Edit Nodes, StartPoint ou Fillet estiver ativa
        if ((state.tool === 'nodes' || state.tool === 'startpoint' || state.tool === 'fillet' || state.tool === 'chamfer') && s.type === 'path') {
          const sx = s.baseW ? s.w / s.baseW : 1;
          const sy = s.baseH ? s.h / s.baseH : 1;
          s.subpaths.forEach((sub, si) => {
            sub.forEach((pt, pi) => {
              const sp = this.worldToScreen(s.x + pt.x * sx, s.y + pt.y * sy);
              const isSel = this.selectedNode && this.selectedNode.shapeId === s.id &&
                this.selectedNode.subIdx === si && this.selectedNode.ptIdx === pi;
              ctx.fillStyle = pi === 0 && state.tool === 'startpoint' ? '#22c55e' : (isSel ? '#ef4444' : '#38bdf8');
              ctx.fillRect(sp.x - 3.5, sp.y - 3.5, 7, 7);
            });
          });
        }
      }

      // Tabs manuais (bolinhas laranja)
      if (s.manualTabs && s.manualTabs.length) {
        ctx.fillStyle = '#f59e0b';
        for (const t of s.manualTabs) {
          const tp = this.worldToScreen(t.x, t.y);
          ctx.beginPath(); ctx.arc(tp.x, tp.y, 4.5, 0, Math.PI * 2); ctx.fill();
        }
      }
    }

    // Lápis (Pen) em andamento
    if (this.penPoints && this.penPoints.length) {
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      this.penPoints.forEach((p, idx) => {
        const sp = this.worldToScreen(p.x, p.y);
        if (idx === 0) ctx.moveTo(sp.x, sp.y); else ctx.lineTo(sp.x, sp.y);
      });
      if (this.penCursor) {
        const cp = this.worldToScreen(this.penCursor.x, this.penCursor.y);
        ctx.lineTo(cp.x, cp.y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Régua (Measure)
    if (this.measureLine) {
      const a = this.worldToScreen(this.measureLine.x1, this.measureLine.y1);
      const b = this.worldToScreen(this.measureLine.x2, this.measureLine.y2);
      const dx = this.measureLine.x2 - this.measureLine.x1;
      const dy = this.measureLine.y2 - this.measureLine.y1;
      const dist = Math.hypot(dx, dy);
      const ang = (Math.atan2(dy, dx) * 180) / Math.PI;
      ctx.save();
      ctx.strokeStyle = '#facc15';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 3]);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(24,26,31,0.88)';
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const label = `${dist.toFixed(2)} mm (ΔX:${dx.toFixed(1)} ΔY:${dy.toFixed(1)} ${ang.toFixed(1)}°)`;
      ctx.fillRect(mx - 4, my - 18, label.length * 6.5 + 8, 16);
      ctx.fillStyle = '#facc15';
      ctx.font = '11px Consolas, monospace';
      ctx.fillText(label, mx, my - 6);
      ctx.restore();
    }

    // Réguas numéricas nas bordas (esquerda e topo)
    ctx.save();
    ctx.fillStyle = '#6b7280';
    ctx.font = '10px Consolas, monospace';
    const rStep = state.view.zoom < 0.7 ? 100 : 40;
    for (let x = 0; x <= state.machine.width; x += rStep) {
      const sp = this.worldToScreen(x, 0);
      ctx.fillText(String(x), sp.x - 6, Math.min(ch - 6, p0.y + 12));
    }
    for (let y = 0; y <= state.machine.height; y += rStep) {
      const sp = this.worldToScreen(0, y);
      ctx.fillText(String(y), Math.max(4, bedX - 24), sp.y + 3);
    }
    ctx.restore();

    if (state.tool === 'select' && state.selectedIds.size > 0) {
      const h = this.getSelectionHandles();
      if (h) {
        const { box, pts } = h;
        ctx.save();
        ctx.strokeStyle = '#3b82f6';
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(box.x1, box.y1, box.x2 - box.x1, box.y2 - box.y1);
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(pts.n.x, pts.n.y);
        ctx.lineTo(pts.rot.x, pts.rot.y);
        ctx.stroke();

        for (const [key, pt] of Object.entries(pts)) {
          if (key === 'rot') {
            ctx.fillStyle = '#22c55e';
            ctx.beginPath(); ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2); ctx.fill();
            ctx.strokeStyle = '#fff'; ctx.stroke();
          } else if (key.startsWith('rot_')) {
            // Arquinho de rotação estilo LightBurn nos 4 cantos externos
            const angles = {
              rot_nw: [Math.PI * 0.9, Math.PI * 1.6],
              rot_ne: [Math.PI * 1.4, Math.PI * 2.1],
              rot_se: [Math.PI * -0.1, Math.PI * 0.6],
              rot_sw: [Math.PI * 0.4, Math.PI * 1.1]
            };
            const [a0, a1] = angles[key];
            ctx.strokeStyle = '#9ca3af';
            ctx.lineWidth = 1.6;
            ctx.beginPath();
            ctx.arc(pt.x, pt.y, 6, a0, a1);
            ctx.stroke();
            ctx.fillStyle = '#9ca3af';
            const ax = pt.x + Math.cos(a1) * 6, ay = pt.y + Math.sin(a1) * 6;
            ctx.beginPath(); ctx.arc(ax, ay, 2, 0, Math.PI * 2); ctx.fill();
          } else {
            ctx.fillStyle = '#ffffff';
            ctx.strokeStyle = '#3b82f6';
            ctx.fillRect(pt.x - 4, pt.y - 4, 8, 8);
            ctx.strokeRect(pt.x - 4, pt.y - 4, 8, 8);
          }
        }
        ctx.restore();
      }
    }

    if (this.marqueeBox) {
      const tl = this.worldToScreen(Math.min(this.marqueeBox.x1, this.marqueeBox.x2), Math.max(this.marqueeBox.y1, this.marqueeBox.y2));
      const br = this.worldToScreen(Math.max(this.marqueeBox.x1, this.marqueeBox.x2), Math.min(this.marqueeBox.y1, this.marqueeBox.y2));
      const crossing = this.marqueeBox.x2 < this.marqueeBox.x1;
      ctx.save();
      ctx.fillStyle = crossing ? 'rgba(34, 197, 94, 0.14)' : 'rgba(59, 130, 246, 0.14)';
      ctx.strokeStyle = crossing ? '#22c55e' : '#3b82f6';
      if (crossing) ctx.setLineDash([5, 4]);
      ctx.lineWidth = 1.4;
      ctx.fillRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
      ctx.strokeRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
      ctx.restore();
    }

    if (state.grbl.connected) {
      const lp = this.worldToScreen(state.grbl.mpos.x, state.grbl.mpos.y);
      ctx.strokeStyle = '#22c55e';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(lp.x - 8, lp.y); ctx.lineTo(lp.x + 8, lp.y);
      ctx.moveTo(lp.x, lp.y - 8); ctx.lineTo(lp.x, lp.y + 8);
      ctx.stroke();
    }
  }
}

function pointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
