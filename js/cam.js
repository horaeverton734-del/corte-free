import { state } from './state.js';
import { shapeToPolylines, offsetPolyline, optimizePolylinesOrder, isClosedPoly } from './geometry.js';
import { generateOffsetFillPolys, applyTabsToPolyline } from './vector_ops.js';

// Motor CAM completo: Line (c/ Kerf & Tabs), Fill (c/ Cross-Hatch & Overscan), Offset Fill, Image (Jarvis, Stucki, Newsprint, Threshold, Grayscale, Passthrough) + Rotary

export function generateJob() {
  const sMax = state.machine.sMax || 1000;
  const rotaryScaleY = state.machine.rotary?.enabled
    ? (100 / Math.max(10, Math.PI * (state.machine.rotary.diameter || 75))) * (state.machine.rotary.circumferenceScale || 1)
    : 1;

  const lines = [
    '; CorteFree G-Code (GRBL 1.1)',
    'G21 ; Milimetros',
    'G90 ; Absoluto',
    'M5 ; Laser desligado'
  ];

  const previewSegments = [];
  let curX = 0, curY = 0;
  let cutDist = 0, rapidDist = 0;
  let estSeconds = 0;

  const mapY = y => y * rotaryScaleY;

  const addMove = (x, y, laserOn, speed, powerPct, color) => {
    const dist = Math.hypot(x - curX, y - curY);
    if (dist < 1e-4 && laserOn) return;
    if (laserOn) {
      cutDist += dist;
      estSeconds += dist / (Math.max(1, speed) / 60);
    } else {
      rapidDist += dist;
      estSeconds += dist / (3000 / 60);
    }
    previewSegments.push({
      x1: curX, y1: curY, x2: x, y2: y,
      laser: laserOn,
      power: powerPct,
      color
    });
    curX = x;
    curY = y;
  };

  let originOffsetX = 0, originOffsetY = 0;
  if (state.machine.startFrom === 'current' && state.shapes.length > 0) {
    let minX = Infinity, minY = Infinity;
    for (const s of state.shapes) {
      if (s.x < minX) minX = s.x;
      if (s.y < minY) minY = s.y;
    }
    originOffsetX = -minX;
    originOffsetY = -minY;
  } else if (state.machine.startFrom === 'user') {
    originOffsetX = state.machine.userOrigin?.x || 0;
    originOffsetY = state.machine.userOrigin?.y || 0;
  }

  for (const layer of state.layers) {
    if (layer.isTool || !layer.output) continue;
    const layerShapes = state.shapes.filter(s => s.layer === layer.id);
    if (!layerShapes.length) continue;

    lines.push(`; --- Camada ${layer.code} (${layer.mode.toUpperCase()}) ---`);
    const pwrS = Math.round((layer.maxPower / 100) * sMax);
    const feed = Math.max(10, Math.round(layer.speed));

    if (layer.mode === 'image') {
      for (const shp of layerShapes) {
        if (shp.type !== 'image' || !shp.imgEl) continue;
        generateImageGcode(shp, layer, sMax, originOffsetX, originOffsetY, mapY, lines, addMove);
      }
      continue;
    }

    let polys = [];
    for (const shp of layerShapes) {
      if (shp.type === 'image') continue;
      const shpPolys = shapeToPolylines(shp).map(poly =>
        poly.map(pt => ({ x: pt.x + originOffsetX, y: pt.y + originOffsetY }))
      );
      polys.push(...shpPolys);
    }
    if (!polys.length) continue;

    if (layer.mode === 'line' || layer.mode === 'offset') {
      if (layer.mode === 'line' && layer.kerf) {
        polys = polys.map(p => (isClosedPoly(p) ? offsetPolyline(p, layer.kerf) : p));
      } else if (layer.mode === 'offset') {
        polys = generateOffsetFillPolys(polys, layer.interval || 0.25);
      }

      const allManualTabs = layerShapes.flatMap(s => (s.manualTabs || []).map(t => ({ x: t.x + originOffsetX, y: t.y + originOffsetY })));
      if (layer.mode === 'line' && (layer.tabCount > 0 || allManualTabs.length > 0)) {
        const tabbed = [];
        const tSize = layer.tabSize || 1.5;
        for (const p of polys) {
          let parts = layer.tabCount > 0 ? applyTabsToPolyline(p, layer.tabCount, tSize) : [p];
          if (allManualTabs.length > 0) {
            parts = parts.flatMap(part => applyManualTabs(part, allManualTabs, tSize));
          }
          tabbed.push(...parts);
        }
        polys = tabbed;
      }

      polys = optimizePolylinesOrder(polys);

      const passes = Math.max(1, layer.passes || 1);
      lines.push(`M4 S0`);
      for (let pass = 0; pass < passes; pass++) {
        if (passes > 1) lines.push(`; Passada ${pass + 1}/${passes}`);
        for (const poly of polys) {
          const start = poly[0];
          const sy = mapY(start.y);
          lines.push(`G0 X${start.x.toFixed(3)} Y${sy.toFixed(3)}`);
          addMove(start.x, start.y, false, 3000, 0, layer.color);
          lines.push(`G1 F${feed} S${pwrS}`);
          for (let i = 1; i < poly.length; i++) {
            const pt = poly[i];
            lines.push(`G1 X${pt.x.toFixed(3)} Y${mapY(pt.y).toFixed(3)}`);
            addMove(pt.x, pt.y, true, feed, layer.maxPower, layer.color);
          }
          lines.push(`S0`);
        }
      }
      lines.push(`M5`);
    } else if (layer.mode === 'fill') {
      const scanLines = generateFillScanlines(polys, layer.interval || 0.12, layer.crossHatch);
      const overscan = layer.overscan || 0;
      lines.push(`M4 S0`);
      for (let i = 0; i < scanLines.length; i++) {
        const seg = scanLines[i];
        const dir = seg.x2 >= seg.x1 ? 1 : -1;
        const startX = seg.x1 - dir * overscan;
        const endX = seg.x2 + dir * overscan;

        if (overscan > 0 && seg.horizontal) {
          lines.push(`G0 X${startX.toFixed(3)} Y${mapY(seg.y1).toFixed(3)}`);
          addMove(startX, seg.y1, false, 3000, 0, layer.color);
          lines.push(`G1 X${seg.x1.toFixed(3)} Y${mapY(seg.y1).toFixed(3)} F${feed} S0`);
          addMove(seg.x1, seg.y1, false, feed, 0, layer.color);
          lines.push(`G1 X${seg.x2.toFixed(3)} Y${mapY(seg.y2).toFixed(3)} S${pwrS}`);
          addMove(seg.x2, seg.y2, true, feed, layer.maxPower, layer.color);
          lines.push(`G1 X${endX.toFixed(3)} Y${mapY(seg.y2).toFixed(3)} S0`);
          addMove(endX, seg.y2, false, feed, 0, layer.color);
        } else {
          lines.push(`G0 X${seg.x1.toFixed(3)} Y${mapY(seg.y1).toFixed(3)}`);
          addMove(seg.x1, seg.y1, false, 3000, 0, layer.color);
          lines.push(`G1 X${seg.x2.toFixed(3)} Y${mapY(seg.y2).toFixed(3)} F${feed} S${pwrS}`);
          addMove(seg.x2, seg.y2, true, feed, layer.maxPower, layer.color);
          lines.push(`S0`);
        }
      }
      lines.push(`M5`);
    }
  }

  lines.push('M5');
  lines.push('G0 X0 Y0 ; Retorna origem');
  addMove(0, 0, false, 3000, 0, '#666');

  return { gcode: lines.join('\n'), previewSegments, cutDist, rapidDist, estSeconds };
}

function generateFillScanlines(polys, interval, crossHatch) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of polys) {
    for (const pt of p) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }

  const segments = [];
  const step = Math.max(0.05, interval);
  let flip = false;

  for (let y = minY + step / 2; y <= maxY; y += step) {
    const xs = [];
    for (const poly of polys) {
      for (let i = 0; i < poly.length - 1; i++) {
        const a = poly[i], b = poly[i + 1];
        if ((a.y <= y && b.y > y) || (b.y <= y && a.y > y)) {
          xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x));
        }
      }
    }
    xs.sort((a, b) => a - b);
    const rowSegs = [];
    for (let i = 0; i + 1 < xs.length; i += 2) {
      if (xs[i + 1] - xs[i] > 0.02) rowSegs.push({ x1: xs[i], y1: y, x2: xs[i + 1], y2: y, horizontal: true });
    }
    if (flip) rowSegs.reverse().forEach(s => segments.push({ x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1, horizontal: true }));
    else segments.push(...rowSegs);
    flip = !flip;
  }

  if (crossHatch) {
    flip = false;
    for (let x = minX + step / 2; x <= maxX; x += step) {
      const ys = [];
      for (const poly of polys) {
        for (let i = 0; i < poly.length - 1; i++) {
          const a = poly[i], b = poly[i + 1];
          if ((a.x <= x && b.x > x) || (b.x <= x && a.x > x)) {
            ys.push(a.y + ((x - a.x) / (b.x - a.x)) * (b.y - a.y));
          }
        }
      }
      ys.sort((a, b) => a - b);
      const colSegs = [];
      for (let i = 0; i + 1 < ys.length; i += 2) {
        if (ys[i + 1] - ys[i] > 0.02) colSegs.push({ x1: x, y1: ys[i], x2: x, y2: ys[i + 1], horizontal: false });
      }
      if (flip) colSegs.reverse().forEach(s => segments.push({ x1: s.x2, y1: s.y2, x2: s.x1, y2: s.y1, horizontal: false }));
      else segments.push(...colSegs);
      flip = !flip;
    }
  }
  return segments;
}

function generateImageGcode(shp, layer, sMax, offX, offY, mapY, lines, addMove) {
  const step = Math.max(0.08, layer.interval || 0.1);
  const cols = Math.max(2, Math.round(shp.w / step));
  const rows = Math.max(2, Math.round(shp.h / step));

  const c = document.createElement('canvas');
  c.width = cols;
  c.height = rows;
  const ctx = c.getContext('2d');
  if (shp.rotation) {
    ctx.translate(cols / 2, rows / 2);
    ctx.rotate((-shp.rotation * Math.PI) / 180);
    ctx.drawImage(shp.imgEl, -cols / 2, -rows / 2, cols, rows);
  } else {
    ctx.drawImage(shp.imgEl, 0, 0, cols, rows);
  }
  const imgData = ctx.getImageData(0, 0, cols, rows).data;

  const lum = new Float32Array(cols * rows);
  for (let i = 0; i < cols * rows; i++) {
    const gray = 0.299 * imgData[i * 4] + 0.587 * imgData[i * 4 + 1] + 0.114 * imgData[i * 4 + 2];
    const a = imgData[i * 4 + 3] / 255;
    lum[i] = (255 - gray) * a;
  }

  const mode = layer.dither || 'jarvis';
  const out = new Float32Array(cols * rows);

  if (mode === 'grayscale') {
    for (let i = 0; i < lum.length; i++) out[i] = lum[i] / 255;
  } else if (mode === 'threshold' || mode === 'passthrough') {
    for (let i = 0; i < lum.length; i++) out[i] = lum[i] > 127 ? 1 : 0;
  } else if (mode === 'newsprint') {
    const cell = 4;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const dx = ((x % cell) - cell / 2 + 0.5) / (cell / 2);
        const dy = ((y % cell) - cell / 2 + 0.5) / (cell / 2);
        const dist = Math.hypot(dx, dy) / 1.414;
        out[y * cols + x] = (lum[y * cols + x] / 255) > dist ? 1 : 0;
      }
    }
  } else {
    const work = new Float32Array(lum);
    const kernel = mode === 'stucki'
      ? [[1,0,8],[2,0,4],[-2,1,2],[-1,1,4],[0,1,8],[1,1,4],[2,1,2],[-2,2,1],[-1,2,2],[0,2,4],[1,2,2],[2,2,1]]
      : [[1,0,7],[2,0,5],[-2,1,3],[-1,1,5],[0,1,7],[1,1,5],[2,1,3],[-2,2,1],[-1,2,3],[0,2,5],[1,2,3],[2,2,1]];
    const div = mode === 'stucki' ? 42 : 48;

    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const idx = y * cols + x;
        const oldVal = work[idx];
        const newVal = oldVal >= 127.5 ? 255 : 0;
        out[idx] = newVal > 0 ? 1 : 0;
        const err = oldVal - newVal;
        for (const [dx, dy, w] of kernel) {
          const nx = x + dx, ny = y + dy;
          if (nx >= 0 && nx < cols && ny >= 0 && ny < rows) {
            work[ny * cols + nx] += (err * w) / div;
          }
        }
      }
    }
  }

  const feed = Math.max(10, Math.round(layer.speed));
  const pwrS = Math.round((layer.maxPower / 100) * sMax);
  const overscan = layer.overscan || 2;

  lines.push(`M4 S0`);
  for (let row = 0; row < rows; row++) {
    const imgRow = rows - 1 - row;
    const yMm = shp.y + offY + row * step;
    const yOut = mapY(yMm);
    const biDir = row % 2 === 1;

    let firstOn = -1, lastOn = -1;
    for (let x = 0; x < cols; x++) {
      if (out[imgRow * cols + x] > 0.05) {
        if (firstOn === -1) firstOn = x;
        lastOn = x;
      }
    }
    if (firstOn === -1) continue;

    const xMinMm = shp.x + offX + firstOn * step;
    const xMaxMm = shp.x + offX + (lastOn + 1) * step;

    if (!biDir) {
      const startX = xMinMm - overscan;
      lines.push(`G0 X${startX.toFixed(3)} Y${yOut.toFixed(3)}`);
      addMove(startX, yMm, false, 3000, 0, layer.color);
      lines.push(`G1 F${feed}`);
      let x = firstOn;
      while (x <= lastOn) {
        const val = out[imgRow * cols + x];
        let runEnd = x + 1;
        while (runEnd <= lastOn && Math.abs(out[imgRow * cols + runEnd] - val) < 0.05) runEnd++;
        const segEndMm = shp.x + offX + runEnd * step;
        const sVal = Math.round(val * pwrS);
        lines.push(`G1 X${segEndMm.toFixed(3)} S${sVal}`);
        addMove(segEndMm, yMm, sVal > 0, feed, val * layer.maxPower, layer.color);
        x = runEnd;
      }
      if (overscan > 0) {
        lines.push(`G1 X${(xMaxMm + overscan).toFixed(3)} S0`);
        addMove(xMaxMm + overscan, yMm, false, feed, 0, layer.color);
      }
    } else {
      const startX = xMaxMm + overscan;
      lines.push(`G0 X${startX.toFixed(3)} Y${yOut.toFixed(3)}`);
      addMove(startX, yMm, false, 3000, 0, layer.color);
      lines.push(`G1 F${feed}`);
      let x = lastOn;
      while (x >= firstOn) {
        const val = out[imgRow * cols + x];
        let runStart = x - 1;
        while (runStart >= firstOn && Math.abs(out[imgRow * cols + runStart] - val) < 0.05) runStart--;
        const segEndMm = shp.x + offX + (runStart + 1) * step;
        const sVal = Math.round(val * pwrS);
        lines.push(`G1 X${segEndMm.toFixed(3)} S${sVal}`);
        addMove(segEndMm, yMm, sVal > 0, feed, val * layer.maxPower, layer.color);
        x = runStart;
      }
      if (overscan > 0) {
        lines.push(`G1 X${(xMinMm - overscan).toFixed(3)} S0`);
        addMove(xMinMm - overscan, yMm, false, feed, 0, layer.color);
      }
    }
  }
  lines.push(`M5`);
}

function applyManualTabs(pts, tabs, tabSize) {
  if (!tabs.length || pts.length < 2) return [pts];
  const half = tabSize / 2;
  const out = [];
  let cur = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const midX = (a.x + b.x) / 2, midY = (a.y + b.y) / 2;
    const hitTab = tabs.some(t => Math.hypot(midX - t.x, midY - t.y) <= half + 0.5 || Math.hypot(b.x - t.x, b.y - t.y) <= half);
    if (hitTab) {
      if (cur.length >= 2) out.push(cur);
      cur = [b];
    } else {
      cur.push(b);
    }
  }
  if (cur.length >= 2) out.push(cur);
  return out;
}
