import { genId } from './state.js';

// Importador SVG, DXF e Imagens Raster

export function parseSVG(svgText, activeLayer = 0) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(svgText, 'image/svg+xml');
  const svgEl = doc.querySelector('svg');
  if (!svgEl) throw new Error('Arquivo SVG inválido.');

  const subpaths = [];
  const elements = svgEl.querySelectorAll('path, rect, circle, ellipse, line, polyline, polygon');

  elements.forEach(el => {
    const tag = el.tagName.toLowerCase();
    const ptsList = [];

    if (tag === 'rect') {
      const x = parseFloat(el.getAttribute('x') || 0);
      const y = parseFloat(el.getAttribute('y') || 0);
      const w = parseFloat(el.getAttribute('width') || 0);
      const h = parseFloat(el.getAttribute('height') || 0);
      if (w > 0 && h > 0) {
        ptsList.push([{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }, { x, y }]);
      }
    } else if (tag === 'circle') {
      const cx = parseFloat(el.getAttribute('cx') || 0);
      const cy = parseFloat(el.getAttribute('cy') || 0);
      const r = parseFloat(el.getAttribute('r') || 0);
      if (r > 0) ptsList.push(sampleEllipse(cx, cy, r, r));
    } else if (tag === 'ellipse') {
      const cx = parseFloat(el.getAttribute('cx') || 0);
      const cy = parseFloat(el.getAttribute('cy') || 0);
      const rx = parseFloat(el.getAttribute('rx') || 0);
      const ry = parseFloat(el.getAttribute('ry') || 0);
      if (rx > 0 && ry > 0) ptsList.push(sampleEllipse(cx, cy, rx, ry));
    } else if (tag === 'line') {
      const x1 = parseFloat(el.getAttribute('x1') || 0);
      const y1 = parseFloat(el.getAttribute('y1') || 0);
      const x2 = parseFloat(el.getAttribute('x2') || 0);
      const y2 = parseFloat(el.getAttribute('y2') || 0);
      ptsList.push([{ x: x1, y: y1 }, { x: x2, y: y2 }]);
    } else if (tag === 'polyline' || tag === 'polygon') {
      const raw = (el.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number);
      const pts = [];
      for (let i = 0; i + 1 < raw.length; i += 2) {
        pts.push({ x: raw[i], y: raw[i + 1] });
      }
      if (tag === 'polygon' && pts.length > 1) pts.push({ ...pts[0] });
      if (pts.length >= 2) ptsList.push(pts);
    } else if (tag === 'path') {
      const d = el.getAttribute('d') || '';
      ptsList.push(...svgPathToPolylines(d));
    }

    for (const p of ptsList) {
      if (p.length >= 2) subpaths.push(p);
    }
  });

  if (!subpaths.length) throw new Error('Nenhum vetor encontrado no SVG.');

  // Normaliza escala (px -> mm: 96dpi => 25.4/96) e posiciona na origem
  const pxToMm = 25.4 / 96;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const sub of subpaths) {
    for (const pt of sub) {
      pt.x *= pxToMm;
      pt.y *= pxToMm;
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }

  // Inverte Y do SVG (top-down -> bottom-up em mm)
  const h = Math.max(1, maxY - minY);
  const w = Math.max(1, maxX - minX);
  const normSubpaths = subpaths.map(sub =>
    sub.map(pt => ({ x: pt.x - minX, y: h - (pt.y - minY) }))
  );

  return {
    id: genId(),
    type: 'path',
    layer: activeLayer,
    x: 20,
    y: 20,
    w,
    h,
    baseW: w,
    baseH: h,
    rotation: 0,
    subpaths: normSubpaths
  };
}

function sampleEllipse(cx, cy, rx, ry, steps = 48) {
  const pts = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  }
  return pts;
}

function svgPathToPolylines(d) {
  const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g);
  if (!tokens) return [];
  const polys = [];
  let cur = [];
  let cx = 0, cy = 0, sx = 0, sy = 0;
  let i = 0;
  let cmd = '';

  const num = () => parseFloat(tokens[i++]);
  const isCmd = t => /^[a-zA-Z]$/.test(t);

  while (i < tokens.length) {
    if (isCmd(tokens[i])) {
      cmd = tokens[i++];
    }
    switch (cmd) {
      case 'M':
        if (cur.length > 1) polys.push(cur);
        cx = num(); cy = num(); sx = cx; sy = cy;
        cur = [{ x: cx, y: cy }];
        cmd = 'L';
        break;
      case 'm':
        if (cur.length > 1) polys.push(cur);
        cx += num(); cy += num(); sx = cx; sy = cy;
        cur = [{ x: cx, y: cy }];
        cmd = 'l';
        break;
      case 'L':
        cx = num(); cy = num();
        cur.push({ x: cx, y: cy });
        break;
      case 'l':
        cx += num(); cy += num();
        cur.push({ x: cx, y: cy });
        break;
      case 'H':
        cx = num();
        cur.push({ x: cx, y: cy });
        break;
      case 'h':
        cx += num();
        cur.push({ x: cx, y: cy });
        break;
      case 'V':
        cy = num();
        cur.push({ x: cx, y: cy });
        break;
      case 'v':
        cy += num();
        cur.push({ x: cx, y: cy });
        break;
      case 'C': {
        const x1 = num(), y1 = num(), x2 = num(), y2 = num(), x = num(), y = num();
        for (let t = 0.1; t <= 1.001; t += 0.1) {
          const mt = 1 - t;
          cur.push({
            x: mt ** 3 * cx + 3 * mt ** 2 * t * x1 + 3 * mt * t ** 2 * x2 + t ** 3 * x,
            y: mt ** 3 * cy + 3 * mt ** 2 * t * y1 + 3 * mt * t ** 2 * y2 + t ** 3 * y
          });
        }
        cx = x; cy = y;
        break;
      }
      case 'c': {
        const x1 = cx + num(), y1 = cy + num(), x2 = cx + num(), y2 = cy + num(), x = cx + num(), y = cy + num();
        for (let t = 0.1; t <= 1.001; t += 0.1) {
          const mt = 1 - t;
          cur.push({
            x: mt ** 3 * cx + 3 * mt ** 2 * t * x1 + 3 * mt * t ** 2 * x2 + t ** 3 * x,
            y: mt ** 3 * cy + 3 * mt ** 2 * t * y1 + 3 * mt * t ** 2 * y2 + t ** 3 * y
          });
        }
        cx = x; cy = y;
        break;
      }
      case 'Q': {
        const x1 = num(), y1 = num(), x = num(), y = num();
        for (let t = 0.1; t <= 1.001; t += 0.1) {
          const mt = 1 - t;
          cur.push({
            x: mt ** 2 * cx + 2 * mt * t * x1 + t ** 2 * x,
            y: mt ** 2 * cy + 2 * mt * t * y1 + t ** 2 * y
          });
        }
        cx = x; cy = y;
        break;
      }
      case 'q': {
        const x1 = cx + num(), y1 = cy + num(), x = cx + num(), y = cy + num();
        for (let t = 0.1; t <= 1.001; t += 0.1) {
          const mt = 1 - t;
          cur.push({
            x: mt ** 2 * cx + 2 * mt * t * x1 + t ** 2 * x,
            y: mt ** 2 * cy + 2 * mt * t * y1 + t ** 2 * y
          });
        }
        cx = x; cy = y;
        break;
      }
      case 'Z':
      case 'z':
        if (cur.length > 0) cur.push({ x: sx, y: sy });
        cx = sx; cy = sy;
        break;
      default:
        i++;
        break;
    }
  }
  if (cur.length > 1) polys.push(cur);
  return polys;
}

export function parseDXF(dxfText, activeLayer = 0) {
  const lines = dxfText.split(/\r?\n/).map(l => l.trim());
  const subpaths = [];
  let i = 0;

  const nextPair = () => {
    if (i + 1 >= lines.length) return null;
    const code = parseInt(lines[i], 10);
    const val = lines[i + 1];
    i += 2;
    return { code, val };
  };

  while (i < lines.length) {
    const pair = nextPair();
    if (!pair) break;
    if (pair.code === 0 && pair.val === 'LINE') {
      let x1 = 0, y1 = 0, x2 = 0, y2 = 0;
      while (i < lines.length) {
        const p = nextPair();
        if (!p || p.code === 0) { i -= 2; break; }
        if (p.code === 10) x1 = parseFloat(p.val);
        if (p.code === 20) y1 = parseFloat(p.val);
        if (p.code === 11) x2 = parseFloat(p.val);
        if (p.code === 21) y2 = parseFloat(p.val);
      }
      subpaths.push([{ x: x1, y: y1 }, { x: x2, y: y2 }]);
    } else if (pair.code === 0 && pair.val === 'CIRCLE') {
      let cx = 0, cy = 0, r = 0;
      while (i < lines.length) {
        const p = nextPair();
        if (!p || p.code === 0) { i -= 2; break; }
        if (p.code === 10) cx = parseFloat(p.val);
        if (p.code === 20) cy = parseFloat(p.val);
        if (p.code === 40) r = parseFloat(p.val);
      }
      if (r > 0) subpaths.push(sampleEllipse(cx, cy, r, r));
    } else if (pair.code === 0 && pair.val === 'ARC') {
      let cx = 0, cy = 0, r = 0, a1 = 0, a2 = 360;
      while (i < lines.length) {
        const p = nextPair();
        if (!p || p.code === 0) { i -= 2; break; }
        if (p.code === 10) cx = parseFloat(p.val);
        if (p.code === 20) cy = parseFloat(p.val);
        if (p.code === 40) r = parseFloat(p.val);
        if (p.code === 50) a1 = parseFloat(p.val);
        if (p.code === 51) a2 = parseFloat(p.val);
      }
      if (a2 < a1) a2 += 360;
      const pts = [];
      const steps = 32;
      for (let s = 0; s <= steps; s++) {
        const deg = a1 + ((a2 - a1) * s) / steps;
        const rad = (deg * Math.PI) / 180;
        pts.push({ x: cx + Math.cos(rad) * r, y: cy + Math.sin(rad) * r });
      }
      subpaths.push(pts);
    } else if (pair.code === 0 && pair.val === 'LWPOLYLINE') {
      const pts = [];
      let closed = false;
      let curX = null;
      while (i < lines.length) {
        const p = nextPair();
        if (!p || p.code === 0) { i -= 2; break; }
        if (p.code === 70) closed = (parseInt(p.val, 10) & 1) === 1;
        if (p.code === 10) curX = parseFloat(p.val);
        if (p.code === 20 && curX !== null) {
          pts.push({ x: curX, y: parseFloat(p.val) });
          curX = null;
        }
      }
      if (closed && pts.length > 1) pts.push({ ...pts[0] });
      if (pts.length >= 2) subpaths.push(pts);
    }
  }

  if (!subpaths.length) throw new Error('Nenhuma geometria DXF suportada encontrada.');

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const sub of subpaths) {
    for (const pt of sub) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
  }

  const w = Math.max(1, maxX - minX);
  const h = Math.max(1, maxY - minY);
  const normSubpaths = subpaths.map(sub =>
    sub.map(pt => ({ x: pt.x - minX, y: pt.y - minY }))
  );

  return {
    id: genId(),
    type: 'path',
    layer: activeLayer,
    x: 20,
    y: 20,
    w,
    h,
    baseW: w,
    baseH: h,
    rotation: 0,
    subpaths: normSubpaths
  };
}
