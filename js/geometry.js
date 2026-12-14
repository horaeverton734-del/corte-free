// Motor geométrico 2D: conversão para polilinhas, transformações, kerf offset e otimização

export function rotatePoint(px, py, cx, cy, angleDeg) {
  if (!angleDeg) return { x: px, y: py };
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos
  };
}

export function shapeToPolylines(shape) {
  const cx = shape.x + shape.w / 2;
  const cy = shape.y + shape.h / 2;
  const rot = shape.rotation || 0;
  let polys = [];

  if (shape.type === 'rect') {
    const r = Math.min(shape.cornerRadius || 0, Math.abs(shape.w) / 2, Math.abs(shape.h) / 2);
    let pts = [];
    if (r > 0.05) {
      const x = shape.x, y = shape.y, w = shape.w, h = shape.h;
      const arc = (acx, acy, a0, a1) => {
        for (let i = 0; i <= 8; i++) {
          const a = a0 + ((a1 - a0) * i) / 8;
          pts.push({ x: acx + Math.cos(a) * r, y: acy + Math.sin(a) * r });
        }
      };
      arc(x + w - r, y + r, -Math.PI / 2, 0);
      arc(x + w - r, y + h - r, 0, Math.PI / 2);
      arc(x + r, y + h - r, Math.PI / 2, Math.PI);
      arc(x + r, y + r, Math.PI, Math.PI * 1.5);
      pts.push({ ...pts[0] });
    } else {
      pts = [
        { x: shape.x, y: shape.y },
        { x: shape.x + shape.w, y: shape.y },
        { x: shape.x + shape.w, y: shape.y + shape.h },
        { x: shape.x, y: shape.y + shape.h },
        { x: shape.x, y: shape.y }
      ];
    }
    polys.push(pts.map(p => rotatePoint(p.x, p.y, cx, cy, rot)));
  } else if (shape.type === 'polygon') {
    const sides = Math.max(3, shape.sides || 6);
    const rx = shape.w / 2;
    const ry = shape.h / 2;
    const pts = [];
    for (let i = 0; i <= sides; i++) {
      const a = (i / sides) * Math.PI * 2 + Math.PI / 2;
      pts.push(rotatePoint(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry, cx, cy, rot));
    }
    polys.push(pts);
  } else if (shape.type === 'slot') {
    const r = Math.min(Math.abs(shape.w), Math.abs(shape.h)) / 2;
    const x = shape.x, y = shape.y, w = shape.w, h = shape.h;
    const pts = [];
    const arc = (acx, acy, a0, a1) => {
      for (let i = 0; i <= 12; i++) {
        const a = a0 + ((a1 - a0) * i) / 12;
        pts.push({ x: acx + Math.cos(a) * r, y: acy + Math.sin(a) * r });
      }
    };
    if (w >= h) {
      arc(x + w - r, y + r, -Math.PI / 2, Math.PI / 2);
      arc(x + r, y + r, Math.PI / 2, Math.PI * 1.5);
    } else {
      arc(x + r, y + h - r, 0, Math.PI);
      arc(x + r, y + r, Math.PI, Math.PI * 2);
    }
    pts.push({ ...pts[0] });
    polys.push(pts.map(p => rotatePoint(p.x, p.y, cx, cy, rot)));
  } else if (shape.type === 'star') {
    const points = Math.max(5, shape.points || 5);
    const rx = shape.w / 2;
    const ry = shape.h / 2;
    const pts = [];
    for (let i = 0; i <= points * 2; i++) {
      const a = (i / (points * 2)) * Math.PI * 2 + Math.PI / 2;
      const mult = i % 2 === 0 ? 1 : 0.42;
      pts.push(rotatePoint(cx + Math.cos(a) * rx * mult, cy + Math.sin(a) * ry * mult, cx, cy, rot));
    }
    polys.push(pts);
  } else if (shape.type === 'ellipse') {
    const steps = 64;
    const rx = shape.w / 2;
    const ry = shape.h / 2;
    const pts = [];
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      pts.push(rotatePoint(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry, cx, cy, rot));
    }
    polys.push(pts);
  } else if (shape.type === 'line') {
    const p1 = rotatePoint(shape.x, shape.y, cx, cy, rot);
    const p2 = rotatePoint(shape.x + shape.w, shape.y + shape.h, cx, cy, rot);
    polys.push([p1, p2]);
  } else if (shape.type === 'path') {
    const sx = shape.baseW ? shape.w / shape.baseW : 1;
    const sy = shape.baseH ? shape.h / shape.baseH : 1;
    for (const sub of shape.subpaths) {
      const pts = sub.map(pt => {
        const px = shape.x + pt.x * sx;
        const py = shape.y + pt.y * sy;
        return rotatePoint(px, py, cx, cy, rot);
      });
      if (pts.length >= 2) polys.push(pts);
    }
  } else if (shape.type === 'text') {
    // Gera contorno vetorial de texto via amostragem de bitmap offscreen ou blocos simples
    polys = textToPolylines(shape);
  } else if (shape.type === 'image') {
    const pts = [
      { x: shape.x, y: shape.y },
      { x: shape.x + shape.w, y: shape.y },
      { x: shape.x + shape.w, y: shape.y + shape.h },
      { x: shape.x, y: shape.y + shape.h },
      { x: shape.x, y: shape.y }
    ];
    polys.push(pts.map(p => rotatePoint(p.x, p.y, cx, cy, rot)));
  }

  return polys;
}

function textToPolylines(shape) {
  // Vetoriza texto renderizando em canvas offscreen e extraindo scanlines/bordas para corte/gravação
  const scale = 6;
  const hPx = Math.max(10, Math.ceil(shape.h * scale));
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const fontStr = `bold ${Math.round(hPx * 0.8)}px ${shape.font || 'Arial'}`;
  ctx.font = fontStr;
  const measuredW = Math.ceil(ctx.measureText(shape.text || 'TEXTO').width) + 8;
  const wPx = Math.max(10, Math.ceil(shape.w * scale), measuredW);
  canvas.width = wPx;
  canvas.height = hPx;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, wPx, hPx);
  ctx.fillStyle = '#fff';
  ctx.font = fontStr;
  ctx.textBaseline = 'middle';
  ctx.fillText(shape.text || 'TEXTO', 2, hPx / 2);

  const img = ctx.getImageData(0, 0, wPx, hPx).data;
  const polys = [];
  const cx = shape.x + shape.w / 2;
  const cy = shape.y + shape.h / 2;
  const rot = shape.rotation || 0;

  for (let y = 0; y < hPx; y += 2) {
    const worldY = shape.y + (hPx - 1 - y) / scale;
    let inRun = false;
    let startX = 0;
    for (let x = 0; x < wPx; x++) {
      const bright = img[(y * wPx + x) * 4] > 128;
      if (bright && !inRun) {
        inRun = true;
        startX = x;
      } else if (!bright && inRun) {
        inRun = false;
        const p1 = rotatePoint(shape.x + startX / scale, worldY, cx, cy, rot);
        const p2 = rotatePoint(shape.x + (x - 1) / scale, worldY, cx, cy, rot);
        polys.push([p1, p2]);
      }
    }
    if (inRun) {
      const p1 = rotatePoint(shape.x + startX / scale, worldY, cx, cy, rot);
      const p2 = rotatePoint(shape.x + (wPx - 1) / scale, worldY, cx, cy, rot);
      polys.push([p1, p2]);
    }
  }
  return polys;
}

export function getShapeBounds(shape) {
  if (shape.type === 'line') {
    const cx = shape.x + shape.w / 2;
    const cy = shape.y + shape.h / 2;
    const rot = shape.rotation || 0;
    const p1 = rotatePoint(shape.x, shape.y, cx, cy, rot);
    const p2 = rotatePoint(shape.x + shape.w, shape.y + shape.h, cx, cy, rot);
    return {
      minX: Math.min(p1.x, p2.x),
      minY: Math.min(p1.y, p2.y),
      maxX: Math.max(p1.x, p2.x),
      maxY: Math.max(p1.y, p2.y)
    };
  }
  const w = Math.abs(shape.w);
  const h = Math.abs(shape.h);
  const rot = shape.rotation || 0;
  if (!rot) {
    return { minX: shape.x, minY: shape.y, maxX: shape.x + w, maxY: shape.y + h };
  }
  const cx = shape.x + w / 2;
  const cy = shape.y + h / 2;
  const corners = [
    rotatePoint(shape.x, shape.y, cx, cy, rot),
    rotatePoint(shape.x + w, shape.y, cx, cy, rot),
    rotatePoint(shape.x + w, shape.y + h, cx, cy, rot),
    rotatePoint(shape.x, shape.y + h, cx, cy, rot)
  ];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const c of corners) {
    if (c.x < minX) minX = c.x;
    if (c.y < minY) minY = c.y;
    if (c.x > maxX) maxX = c.x;
    if (c.y > maxY) maxY = c.y;
  }
  return { minX, minY, maxX, maxY };
}

export function getSelectionBounds(shapes) {
  if (!shapes.length) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of shapes) {
    const b = getShapeBounds(s);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

export function isClosedPoly(pts) {
  if (pts.length < 3) return false;
  const first = pts[0];
  const last = pts[pts.length - 1];
  return Math.hypot(first.x - last.x, first.y - last.y) < 0.05;
}

// Offset / Kerf simplificado para polígonos fechados
export function offsetPolyline(pts, offset) {
  if (!offset || pts.length < 3 || !isClosedPoly(pts)) return pts;
  const open = pts.slice(0, -1);
  // Calcula área assinada para saber sentido horário/anti-horário
  let area = 0;
  for (let i = 0; i < open.length; i++) {
    const a = open[i];
    const b = open[(i + 1) % open.length];
    area += a.x * b.y - b.x * a.y;
  }
  const sign = area >= 0 ? 1 : -1;
  const d = offset * sign;
  const out = [];

  for (let i = 0; i < open.length; i++) {
    const prev = open[(i - 1 + open.length) % open.length];
    const curr = open[i];
    const next = open[(i + 1) % open.length];

    const v1x = curr.x - prev.x, v1y = curr.y - prev.y;
    const l1 = Math.hypot(v1x, v1y) || 1;
    const n1x = (v1y / l1) * d, n1y = (-v1x / l1) * d;

    const v2x = next.x - curr.x, v2y = next.y - curr.y;
    const l2 = Math.hypot(v2x, v2y) || 1;
    const n2x = (v2y / l2) * d, n2y = (-v2x / l2) * d;

    let nx = n1x + n2x;
    let ny = n1y + n2y;
    const nl = Math.hypot(nx, ny);
    if (nl < 1e-6) {
      out.push({ x: curr.x + n1x, y: curr.y + n1y });
    } else {
      const cosHalf = (n1x * n2x + n1y * n2y) / (d * d || 1);
      const scale = Math.min(2.5, Math.abs(d) / (nl * Math.max(0.35, Math.sqrt((1 + cosHalf) / 2))));
      out.push({ x: curr.x + nx * scale, y: curr.y + ny * scale });
    }
  }
  out.push({ ...out[0] });
  return out;
}

// Otimizador Nearest-Neighbor para minimizar G0 (deslocamento rápido)
export function optimizePolylinesOrder(polys) {
  if (polys.length <= 1) return polys;
  const remaining = polys.map((p, i) => ({ pts: p, idx: i }));
  const ordered = [];
  let curX = 0, curY = 0;

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    let reverse = false;

    for (let i = 0; i < remaining.length; i++) {
      const p = remaining[i].pts;
      const dStart = Math.hypot(p[0].x - curX, p[0].y - curY);
      if (dStart < bestDist) {
        bestDist = dStart;
        bestIdx = i;
        reverse = false;
      }
      if (!isClosedPoly(p)) {
        const last = p[p.length - 1];
        const dEnd = Math.hypot(last.x - curX, last.y - curY);
        if (dEnd < bestDist) {
          bestDist = dEnd;
          bestIdx = i;
          reverse = true;
        }
      }
    }

    const chosen = remaining.splice(bestIdx, 1)[0].pts;
    const finalPts = reverse ? [...chosen].reverse() : chosen;
    ordered.push(finalPts);
    const endPt = finalPts[finalPts.length - 1];
    curX = endPt.x;
    curY = endPt.y;
  }

  return ordered;
}

// Arredonda um canto específico de um subpath fechado/aberto com raio em mm
export function filletCornerInSubpath(sub, ptIdx, radius) {
  if (sub.length < 3 || radius <= 0.1) return sub;
  const closed = Math.hypot(sub[0].x - sub[sub.length - 1].x, sub[0].y - sub[sub.length - 1].y) < 0.05;
  const pts = closed ? sub.slice(0, -1) : [...sub];
  const n = pts.length;
  if (!closed && (ptIdx === 0 || ptIdx === n - 1)) return sub;

  const prev = pts[(ptIdx - 1 + n) % n];
  const curr = pts[ptIdx];
  const next = pts[(ptIdx + 1) % n];

  const v1x = prev.x - curr.x, v1y = prev.y - curr.y;
  const v2x = next.x - curr.x, v2y = next.y - curr.y;
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (l1 < 0.2 || l2 < 0.2) return sub;

  const u1x = v1x / l1, u1y = v1y / l1;
  const u2x = v2x / l2, u2y = v2y / l2;
  const dot = Math.max(-0.999, Math.min(0.999, u1x * u2x + u1y * u2y));
  const angle = Math.acos(dot);
  if (angle < 0.05 || angle > Math.PI - 0.05) return sub;

  const tanDist = Math.min(radius / Math.tan(angle / 2), l1 * 0.45, l2 * 0.45);
  const p1 = { x: curr.x + u1x * tanDist, y: curr.y + u1y * tanDist };
  const p2 = { x: curr.x + u2x * tanDist, y: curr.y + u2y * tanDist };

  const arcPts = [];
  const steps = 8;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const mt = 1 - t;
    arcPts.push({
      x: mt * mt * p1.x + 2 * mt * t * curr.x + t * t * p2.x,
      y: mt * mt * p1.y + 2 * mt * t * curr.y + t * t * p2.y
    });
  }

  pts.splice(ptIdx, 1, ...arcPts);
  if (closed) pts.push({ ...pts[0] });
  return pts;
}
