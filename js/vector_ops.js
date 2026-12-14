import { genId } from './state.js';
import { shapeToPolylines, offsetPolyline, isClosedPoly, getShapeBounds } from './geometry.js';

// Operações Vetoriais Avançadas:
// Convert to Path, Booleanas 2D, Offset Fill, Tabs/Bridges, Trace Image, QR Code Offline, Export SVG/DXF

export function convertShapeToPath(shape) {
  if (shape.type === 'path') return shape;
  const polys = shapeToPolylines(shape);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of polys) {
    for (const pt of p) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }
  const w = Math.max(0.5, maxX - minX);
  const h = Math.max(0.5, maxY - minY);
  const subpaths = polys.map(p => p.map(pt => ({ x: pt.x - minX, y: pt.y - minY })));
  return {
    id: shape.id,
    type: 'path',
    layer: shape.layer,
    x: minX,
    y: minY,
    w,
    h,
    baseW: w,
    baseH: h,
    rotation: 0,
    subpaths
  };
}

// --- BOOLEANAS 2D (Raster-Contour & Sutherland-Hodgman/Grid-Marching para formas arbitrárias) ---
// Usa amostragem de alta precisão (0.2mm) + Marching Squares para suportar Union, Subtract, Intersection e Weld em qualquer polígono côncavo/convexo
export function booleanShapes(shapes, op = 'union') {
  if (shapes.length < 2) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const polysPerShape = shapes.map(s => {
    const ps = shapeToPolylines(s);
    for (const p of ps) {
      for (const pt of p) {
        if (pt.x < minX) minX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y > maxY) maxY = pt.y;
      }
    }
    return ps;
  });

  const pad = 2;
  minX -= pad; minY -= pad; maxX += pad; maxY += pad;
  const wMm = maxX - minX;
  const hMm = maxY - minY;
  const maxDim = Math.max(wMm, hMm);
  const res = Math.max(0.15, maxDim / 360); // até 360px de grade
  const cols = Math.ceil(wMm / res);
  const rows = Math.ceil(hMm / res);

  const masks = polysPerShape.map(polys => {
    const c = document.createElement('canvas');
    c.width = cols;
    c.height = rows;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, cols, rows);
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    for (const poly of polys) {
      poly.forEach((pt, idx) => {
        const px = (pt.x - minX) / res;
        const py = (pt.y - minY) / res;
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.closePath();
    }
    ctx.fill('evenodd');
    const data = ctx.getImageData(0, 0, cols, rows).data;
    const grid = new Uint8Array(cols * rows);
    for (let i = 0; i < cols * rows; i++) grid[i] = data[i * 4] > 127 ? 1 : 0;
    return grid;
  });

  const outGrid = new Uint8Array(cols * rows);
  for (let i = 0; i < cols * rows; i++) {
    let val = masks[0][i];
    for (let k = 1; k < masks.length; k++) {
      if (op === 'union' || op === 'weld') val = val | masks[k][i];
      else if (op === 'subtract') val = val & (1 - masks[k][i]);
      else if (op === 'intersect') val = val & masks[k][i];
    }
    outGrid[i] = val;
  }

  const contours = extractContoursFromGrid(outGrid, cols, rows, res, minX, minY);
  if (!contours.length) return null;

  let bMinX = Infinity, bMinY = Infinity, bMaxX = -Infinity, bMaxY = -Infinity;
  for (const c of contours) {
    for (const pt of c) {
      if (pt.x < bMinX) bMinX = pt.x;
      if (pt.y < bMinY) bMinY = pt.y;
      if (pt.x > bMaxX) bMaxX = pt.x;
      if (pt.y > bMaxY) bMaxY = pt.y;
    }
  }
  const bw = Math.max(0.5, bMaxX - bMinX);
  const bh = Math.max(0.5, bMaxY - bMinY);
  return {
    id: genId(),
    type: 'path',
    layer: shapes[0].layer,
    x: bMinX,
    y: bMinY,
    w: bw,
    h: bh,
    baseW: bw,
    baseH: bh,
    rotation: 0,
    subpaths: contours.map(c => c.map(pt => ({ x: pt.x - bMinX, y: pt.y - bMinY })))
  };
}

// --- TRACE IMAGE (Marching Squares + Ramer-Douglas-Peucker) ---
export function traceImageShape(imgShape, threshold = 128, simplifyTol = 0.25) {
  const maxPx = 300;
  const aspect = imgShape.w / imgShape.h;
  const cols = aspect >= 1 ? maxPx : Math.max(20, Math.round(maxPx * aspect));
  const rows = aspect >= 1 ? Math.max(20, Math.round(maxPx / aspect)) : maxPx;
  const resX = imgShape.w / cols;
  const resY = imgShape.h / rows;

  const c = document.createElement('canvas');
  c.width = cols;
  c.height = rows;
  const ctx = c.getContext('2d');
  ctx.drawImage(imgShape.imgEl, 0, 0, cols, rows);
  const data = ctx.getImageData(0, 0, cols, rows).data;

  const grid = new Uint8Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      // Y invertido porque imagem é top-down e mesa é bottom-up
      const srcY = rows - 1 - y;
      const idx = (srcY * cols + x) * 4;
      const gray = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
      const alpha = data[idx + 3] / 255;
      grid[y * cols + x] = (gray < threshold && alpha > 0.3) ? 1 : 0;
    }
  }

  const rawContours = extractContoursFromGrid(grid, cols, rows, 1, 0, 0);
  const subpaths = rawContours
    .map(cnt => rdpSimplify(cnt.map(pt => ({ x: pt.x * resX, y: pt.y * resY })), simplifyTol))
    .filter(cnt => cnt.length >= 3);

  if (!subpaths.length) throw new Error('Nenhum contorno detectado com esse limiar.');

  return {
    id: genId(),
    type: 'path',
    layer: imgShape.layer,
    x: imgShape.x,
    y: imgShape.y,
    w: imgShape.w,
    h: imgShape.h,
    baseW: imgShape.w,
    baseH: imgShape.h,
    rotation: 0,
    subpaths
  };
}

function extractContoursFromGrid(grid, cols, rows, scale, offX, offY) {
  // Gera segmentos de borda por Marching Squares e encadeia em polilinhas fechadas
  const segs = [];
  const val = (x, y) => (x >= 0 && x < cols && y >= 0 && y < rows ? grid[y * cols + x] : 0);

  for (let y = -1; y < rows; y++) {
    for (let x = -1; x < cols; x++) {
      const tl = val(x, y + 1);
      const tr = val(x + 1, y + 1);
      const br = val(x + 1, y);
      const bl = val(x, y);
      const code = (tl << 3) | (tr << 2) | (br << 1) | bl;
      if (code === 0 || code === 15) continue;

      const top = { x: x + 0.5, y: y + 1 };
      const right = { x: x + 1, y: y + 0.5 };
      const bottom = { x: x + 0.5, y: y };
      const left = { x: x, y: y + 0.5 };

      const add = (a, b) => segs.push([a, b]);
      switch (code) {
        case 1: add(left, bottom); break;
        case 2: add(bottom, right); break;
        case 3: add(left, right); break;
        case 4: add(right, top); break;
        case 5: add(left, top); add(bottom, right); break;
        case 6: add(bottom, top); break;
        case 7: add(left, top); break;
        case 8: add(top, left); break;
        case 9: add(top, bottom); break;
        case 10: add(top, right); add(left, bottom); break;
        case 11: add(top, right); break;
        case 12: add(right, left); break;
        case 13: add(right, bottom); break;
        case 14: add(bottom, left); break;
      }
    }
  }

  // Encadeia segmentos por chave espacial
  const key = p => `${Math.round(p.x * 2)},${Math.round(p.y * 2)}`;
  const adj = new Map();
  segs.forEach(([a, b], idx) => {
    const ka = key(a), kb = key(b);
    if (!adj.has(ka)) adj.set(ka, []);
    if (!adj.has(kb)) adj.set(kb, []);
    adj.get(ka).push({ pt: b, idx });
    adj.get(kb).push({ pt: a, idx });
  });

  const used = new Uint8Array(segs.length);
  const contours = [];

  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const poly = [segs[i][0], segs[i][1]];
    let curr = segs[i][1];
    let guard = 0;
    while (guard++ < 10000) {
      const neighbors = adj.get(key(curr)) || [];
      const next = neighbors.find(n => !used[n.idx]);
      if (!next) break;
      used[next.idx] = 1;
      curr = next.pt;
      poly.push(curr);
      if (Math.hypot(curr.x - poly[0].x, curr.y - poly[0].y) < 0.1) break;
    }
    if (poly.length >= 4) {
      contours.push(poly.map(p => ({ x: offX + p.x * scale, y: offY + p.y * scale })));
    }
  }
  return contours;
}

function rdpSimplify(pts, tol) {
  if (pts.length < 3) return pts;
  let dMax = 0, idx = 0;
  const first = pts[0], last = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = perpDist(pts[i], first, last);
    if (d > dMax) { dMax = d; idx = i; }
  }
  if (dMax > tol) {
    const left = rdpSimplify(pts.slice(0, idx + 1), tol);
    const right = rdpSimplify(pts.slice(idx), tol);
    return [...left.slice(0, -1), ...right];
  }
  return [first, last];
}

function perpDist(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (len2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

// --- OFFSET FILL (Anéis concêntricos) ---
export function generateOffsetFillPolys(polys, interval = 0.2) {
  const result = [];
  const step = Math.max(0.08, interval);
  for (const poly of polys) {
    if (!isClosedPoly(poly)) continue;
    let current = poly;
    for (let ring = 0; ring < 120; ring++) {
      result.push(current);
      const next = offsetPolyline(current, -step);
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of next) {
        if (p.x < minX) minX = p.x; if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y; if (p.y > maxY) maxY = p.y;
      }
      if (maxX - minX < step * 1.5 || maxY - minY < step * 1.5) break;
      current = next;
    }
  }
  return result;
}

// --- TABS / BRIDGES (Pontes de fixação no MDF) ---
export function applyTabsToPolyline(pts, tabCount = 2, tabSize = 1.5) {
  if (tabCount <= 0 || tabSize <= 0 || pts.length < 2) return [pts];
  let totalLen = 0;
  for (let i = 1; i < pts.length; i++) {
    totalLen += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
  }
  if (totalLen < tabSize * tabCount * 2) return [pts];

  const tabCenters = [];
  for (let k = 0; k < tabCount; k++) {
    tabCenters.push(((k + 0.5) / tabCount) * totalLen);
  }

  const outPolys = [];
  let curPoly = [pts[0]];
  let accum = 0;
  let tabIdx = 0;

  for (let i = 1; i < pts.length; i++) {
    let a = pts[i - 1];
    const b = pts[i];
    const segLen = Math.hypot(b.x - a.x, b.y - a.y);
    if (segLen < 1e-5) continue;

    while (tabIdx < tabCenters.length) {
      const gapStart = tabCenters[tabIdx] - tabSize / 2;
      const gapEnd = tabCenters[tabIdx] + tabSize / 2;
      if (gapStart > accum + segLen) break;

      if (gapStart > accum) {
        const t = (gapStart - accum) / segLen;
        curPoly.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
      if (curPoly.length >= 2) outPolys.push(curPoly);
      curPoly = [];

      if (gapEnd <= accum + segLen) {
        const t = (gapEnd - accum) / segLen;
        const resumePt = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
        curPoly.push(resumePt);
        tabIdx++;
      } else {
        break;
      }
    }

    if (tabIdx >= tabCenters.length || accum + segLen < tabCenters[tabIdx] - tabSize / 2) {
      curPoly.push(b);
    }
    accum += segLen;
  }

  if (curPoly.length >= 2) outPolys.push(curPoly);
  return outPolys;
}

// --- EXPORTAR SVG / DXF ---
export function exportToSVG(shapes, layers, machine) {
  const w = machine.width;
  const h = machine.height;
  const paths = [];
  for (const s of shapes) {
    const l = layers[s.layer];
    if (l && !l.show) continue;
    const stroke = l ? l.color : '#000';
    for (const poly of shapeToPolylines(s)) {
      const d = poly.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(3)},${(h - p.y).toFixed(3)}`).join(' ');
      paths.push(`<path d="${d}" fill="none" stroke="${stroke}" stroke-width="0.2" />`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}mm" height="${h}mm" viewBox="0 0 ${w} ${h}">\n${paths.join('\n')}\n</svg>`;
}

export function exportToDXF(shapes, layers) {
  const out = ['0', 'SECTION', '2', 'ENTITIES'];
  for (const s of shapes) {
    const l = layers[s.layer];
    if (l && !l.show) continue;
    for (const poly of shapeToPolylines(s)) {
      for (let i = 0; i < poly.length - 1; i++) {
        out.push(
          '0', 'LINE',
          '8', l ? l.code : '0',
          '10', poly[i].x.toFixed(4), '20', poly[i].y.toFixed(4),
          '11', poly[i + 1].x.toFixed(4), '21', poly[i + 1].y.toFixed(4)
        );
      }
    }
  }
  out.push('0', 'ENDSEC', '0', 'EOF');
  return out.join('\n');
}

// --- GERADOR DE QR CODE OFFLINE (Versão 2 - 25x25 módulos, Byte Mode, ECC-L) ---
export function generateQRShape(text, activeLayer = 0, sizeMm = 30) {
  const matrix = buildSimpleQRMatrix(text);
  const n = matrix.length;
  const cell = sizeMm / n;
  const subpaths = [];

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) {
        const x = c * cell;
        const y = (n - 1 - r) * cell;
        subpaths.push([
          { x, y },
          { x: x + cell, y },
          { x: x + cell, y: y + cell },
          { x, y: y + cell },
          { x, y }
        ]);
      }
    }
  }

  return {
    id: genId(),
    type: 'path',
    layer: activeLayer,
    x: 20,
    y: 20,
    w: sizeMm,
    h: sizeMm,
    baseW: sizeMm,
    baseH: sizeMm,
    rotation: 0,
    subpaths
  };
}

// Implementação compacta de QR Code Versão 2 (25x25, até 32 chars UTF-8)
function buildSimpleQRMatrix(text) {
  const N = 25;
  const m = Array.from({ length: N }, () => Array(N).fill(null));

  const placeFinder = (r0, c0) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r, cc = c0 + c;
        if (rr < 0 || rr >= N || cc < 0 || cc >= N) continue;
        const on = (r >= 0 && r <= 6 && c >= 0 && c <= 6) &&
          (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        m[rr][cc] = on ? 1 : 0;
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, N - 7);
  placeFinder(N - 7, 0);

  // Alignment pattern at (18, 18) for V2
  for (let r = -2; r <= 2; r++) {
    for (let c = -2; c <= 2; c++) {
      m[18 + r][18 + c] = (Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0)) ? 1 : 0;
    }
  }
  // Timing patterns
  for (let i = 8; i < N - 8; i++) {
    if (m[6][i] === null) m[6][i] = i % 2 === 0 ? 1 : 0;
    if (m[i][6] === null) m[i][6] = i % 2 === 0 ? 1 : 0;
  }
  m[17][8] = 1; // Dark module

  // Reserva área de formato
  for (let i = 0; i < 9; i++) {
    if (m[8][i] === null) m[8][i] = 0;
    if (m[i][8] === null) m[i][8] = 0;
  }
  for (let i = N - 8; i < N; i++) {
    if (m[8][i] === null) m[8][i] = 0;
    if (m[i][8] === null) m[i][8] = 0;
  }

  // Codifica dados (Byte mode 0100 + len 8bits + bytes + pad até 34 bytes)
  const bytes = new TextEncoder().encode(text.slice(0, 32));
  const bits = [0, 1, 0, 0];
  for (let i = 7; i >= 0; i--) bits.push((bytes.length >> i) & 1);
  for (const b of bytes) {
    for (let i = 7; i >= 0; i--) bits.push((b >> i) & 1);
  }
  while (bits.length < 34 * 8) bits.push(0);
  const dataCodewords = [];
  for (let i = 0; i < 34; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b];
    dataCodewords.push(val);
  }
  const ecc = rsEncode(dataCodewords, 10);
  const allBits = [];
  for (const cw of [...dataCodewords, ...ecc]) {
    for (let i = 7; i >= 0; i--) allBits.push((cw >> i) & 1);
  }

  // Preenche matriz em zig-zag com máscara 0 ((r+c)%2 === 0)
  let bitIdx = 0;
  let up = true;
  for (let col = N - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < N; i++) {
      const r = up ? N - 1 - i : i;
      for (let dc = 0; dc < 2; dc++) {
        const c = col - dc;
        if (m[r][c] === null) {
          const bit = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
          m[r][c] = bit ^ ((r + c) % 2 === 0 ? 1 : 0);
        }
      }
    }
    up = !up;
  }

  // Formato ECC-L (01) + Mask 0 (000) -> 01000 -> BCH + mask 101010000010010 = 111011111000100
  const fmt = '111011111000100';
  const coords1 = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
  const coords2 = [[24,8],[23,8],[22,8],[21,8],[20,8],[19,8],[18,8],[8,17],[8,18],[8,19],[8,20],[8,21],[8,22],[8,23],[8,24]];
  for (let i = 0; i < 15; i++) {
    const bit = parseInt(fmt[i], 10);
    m[coords1[i][0]][coords1[i][1]] = bit;
    m[coords2[i][0]][coords2[i][1]] = bit;
  }

  return m;
}

function rsEncode(data, nsym) {
  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    gfExp[i] = x; gfLog[x] = i;
    x <<= 1; if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) gfExp[i] = gfExp[i - 255];
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : gfExp[gfLog[a] + gfLog[b]]);

  let gen = [1];
  for (let i = 0; i < nsym; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], gfExp[i]);
    }
    gen = next;
  }

  const res = new Array(data.length + nsym).fill(0);
  data.forEach((v, i) => (res[i] = v));
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], coef);
    }
  }
  return res.slice(data.length);
}

// Chanfrar canto específico (corte reto com distância em mm)
export function chamferCornerInSubpath(sub, ptIdx, dist) {
  if (sub.length < 3 || dist <= 0.1) return sub;
  const closed = Math.hypot(sub[0].x - sub[sub.length - 1].x, sub[0].y - sub[sub.length - 1].y) < 0.05;
  const pts = closed ? sub.slice(0, -1) : [...sub];
  const n = pts.length;
  if (!closed && (ptIdx === 0 || ptIdx === n - 1)) return sub;

  const prev = pts[(ptIdx - 1 + n) % n];
  const curr = pts[ptIdx];
  const next = pts[(ptIdx + 1) % n];
  const l1 = Math.hypot(prev.x - curr.x, prev.y - curr.y);
  const l2 = Math.hypot(next.x - curr.x, next.y - curr.y);
  if (l1 < 0.2 || l2 < 0.2) return sub;

  const d1 = Math.min(dist, l1 * 0.45);
  const d2 = Math.min(dist, l2 * 0.45);
  const p1 = { x: curr.x + ((prev.x - curr.x) / l1) * d1, y: curr.y + ((prev.y - curr.y) / l1) * d1 };
  const p2 = { x: curr.x + ((next.x - curr.x) / l2) * d2, y: curr.y + ((next.y - curr.y) / l2) * d2 };

  pts.splice(ptIdx, 1, p1, p2);
  if (closed) pts.push({ ...pts[0] });
  return pts;
}

// Nesting (Aproveitamento automático de chapa MDF por prateleiras ordenadas por altura)
export function nestShapesOnBed(shapes, bedW, bedH, gap = 4) {
  if (!shapes.length) return;
  const items = shapes.map(s => {
    const b = getShapeBounds(s);
    return { s, b, w: b.maxX - b.minX, h: b.maxY - b.minY };
  });
  items.sort((a, b) => b.h - a.h);

  let curX = gap;
  let curY = gap;
  let rowH = 0;

  for (const it of items) {
    if (curX + it.w + gap > bedW && curX > gap) {
      curX = gap;
      curY += rowH + gap;
      rowH = 0;
    }
    const dx = curX - it.b.minX;
    const dy = curY - it.b.minY;
    it.s.x = Math.round((it.s.x + dx) * 10) / 10;
    it.s.y = Math.round((it.s.y + dy) * 10) / 10;
    curX += it.w + gap;
    if (it.h > rowH) rowH = it.h;
  }
}
