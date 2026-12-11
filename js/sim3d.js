// Motor de Simulação 3D em Canvas 2D puro (100% offline, zero dependências)
// Renderiza máquina laser 3D, chapa de MDF, pórtico Y, cabeçote X, feixe ativo, faíscas e gravação progressiva.

export class LaserSim3D {
  constructor(canvas) {
    if (!canvas) throw new Error('LaserSim3D: canvas é obrigatório.');
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    this.machine = { width: 400, height: 400 };
    this.job = { previewSegments: [], cutDist: 0, rapidDist: 0, estSeconds: 0 };
    this.segments = [];

    // Estado da animação
    this.progressIndex = 0; // inteiro: quantos segmentos foram concluídos
    this.subT = 0;          // fração [0..1] do segmento atual durante play()
    this.playing = false;
    this.speedMult = 1;
    this._rafId = null;
    this._lastTime = 0;
    this._destroyed = false;

    // Callbacks opcionais para sincronia com UI
    this.onProgress = null;
    this.onStateChange = null;

    // Câmera orbital 3D (sistema Z-up)
    this.camera = {
      yaw: -0.62,
      pitch: 0.60,
      distance: 680,
      panX: 0,
      panY: 0
    };

    // Estado do ponteiro (órbita / pan)
    this._drag = {
      active: false,
      mode: 'orbit', // 'orbit' | 'pan'
      lastX: 0,
      lastY: 0
    };

    // Partículas de faísca
    this._sparks = [];

    // Posição atual do cabeçote (mm da máquina)
    this._head = { x: 0, y: 0, laser: false, power: 0, color: '#ef4444' };

    this._dpr = 1;
    this._viewW = 800;
    this._viewH = 500;

    this._bindEvents();
    this.resize();
    this.resetView();
    this.render();
  }

  // ==================== API PÚBLICA ====================

  loadJob(job, machine) {
    this.pause();
    if (machine && typeof machine.width === 'number' && typeof machine.height === 'number') {
      this.machine = {
        width: Math.max(50, machine.width),
        height: Math.max(50, machine.height)
      };
    }

    const segs = Array.isArray(job?.previewSegments) ? job.previewSegments : [];
    this.job = job || { previewSegments: [], cutDist: 0, rapidDist: 0, estSeconds: 0 };
    this.segments = segs.map(s => {
      const dx = (s.x2 || 0) - (s.x1 || 0);
      const dy = (s.y2 || 0) - (s.y1 || 0);
      const dist = Math.hypot(dx, dy);
      return {
        x1: s.x1 || 0,
        y1: s.y1 || 0,
        x2: s.x2 || 0,
        y2: s.y2 || 0,
        laser: Boolean(s.laser),
        power: typeof s.power === 'number' ? s.power : (s.laser ? 80 : 0),
        color: s.color || '#ef4444',
        dist
      };
    });

    this._sparks = [];
    this.progressIndex = 0;
    this.subT = 0;
    this._updateHeadFromProgress();
    this.resetView();
    this.render();
  }

  setProgress(index) {
    const total = this.segments.length;
    const clamped = Math.max(0, Math.min(total, Math.floor(Number(index) || 0)));
    this.progressIndex = clamped;
    this.subT = 0;
    this._updateHeadFromProgress();
    this.render();
  }

  play() {
    if (this._destroyed) return;
    if (this.segments.length === 0) return;

    if (this.progressIndex >= this.segments.length) {
      this.progressIndex = 0;
      this.subT = 0;
      this._sparks = [];
    }

    if (this.playing) return;
    this.playing = true;
    this._lastTime = performance.now();
    this._notifyState();
    this._loop(this._lastTime);
  }

  pause() {
    if (!this.playing && !this._rafId) return;
    this.playing = false;
    if (this._rafId) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this._notifyState();
    this.render();
  }

  setSpeed(mult) {
    const v = Number(mult);
    this.speedMult = Number.isFinite(v) && v > 0 ? Math.min(50, v) : 1;
  }

  resetView() {
    const maxDim = Math.max(this.machine.width || 400, this.machine.height || 400);
    this.camera.yaw = -0.62;
    this.camera.pitch = 0.60;
    this.camera.distance = maxDim * 1.68;
    this.camera.panX = 0;
    this.camera.panY = 0;
    this.render();
  }

  resize() {
    if (this._destroyed) return;
    const rect = this.canvas.getBoundingClientRect();
    const w = Math.max(100, Math.floor(rect.width || this.canvas.width || 800));
    const h = Math.max(100, Math.floor(rect.height || this.canvas.height || 500));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (this.canvas.width !== Math.floor(w * dpr) || this.canvas.height !== Math.floor(h * dpr)) {
      this.canvas.width = Math.floor(w * dpr);
      this.canvas.height = Math.floor(h * dpr);
    }
    this._dpr = dpr;
    this._viewW = w;
    this._viewH = h;
    this.render();
  }

  destroy() {
    this._destroyed = true;
    this.pause();
    this._unbindEvents();
    this._sparks = [];
    this.segments = [];
  }

  // ==================== LOOP & INTERAÇÃO ====================

  _loop = (now) => {
    if (this._destroyed || !this.playing) return;

    const dt = Math.min(0.05, Math.max(0.001, (now - this._lastTime) / 1000));
    this._lastTime = now;

    this._advanceAnimation(dt);
    this._updateSparks(dt);
    this.render();

    if (this.playing) {
      this._rafId = requestAnimationFrame(this._loop);
    }
  };

  _advanceAnimation(dt) {
    const total = this.segments.length;
    if (this.progressIndex >= total) {
      this.playing = false;
      this._rafId = null;
      this._notifyState();
      return;
    }

    // Orçamento de distância em mm para este frame
    // Velocidade base confortável: corte ~120mm/s, rápido ~450mm/s
    let remainingTime = dt * this.speedMult;
    let safety = 0;

    while (remainingTime > 0 && this.progressIndex < total && safety < 2000) {
      safety++;
      const seg = this.segments[this.progressIndex];
      const baseSpeed = seg.laser ? 140 : 480; // mm/s em 1x
      const segTime = Math.max(0.0004, seg.dist / baseSpeed);
      const timeLeftInSeg = (1 - this.subT) * segTime;

      if (remainingTime >= timeLeftInSeg) {
        remainingTime -= timeLeftInSeg;
        this.progressIndex++;
        this.subT = 0;
      } else {
        this.subT += remainingTime / segTime;
        remainingTime = 0;
      }
    }

    // Se excedeu o limite de segurança em arquivos gigantes, garante avanço
    if (safety >= 2000 && this.progressIndex < total) {
      const step = Math.max(1, Math.floor(total / 200));
      this.progressIndex = Math.min(total, this.progressIndex + step);
      this.subT = 0;
    }

    this._updateHeadFromProgress();

    // Emite faíscas quando o laser está ativo
    if (this._head.laser && this.playing) {
      const count = this._head.power > 60 ? 3 : 1;
      for (let i = 0; i < count; i++) {
        this._spawnSpark(this._head.x, this._head.y);
      }
    }

    if (typeof this.onProgress === 'function') {
      this.onProgress(this.progressIndex, total);
    }

    if (this.progressIndex >= total) {
      this.playing = false;
      this._rafId = null;
      this._head.laser = false;
      this._notifyState();
    }
  }

  _updateHeadFromProgress() {
    const total = this.segments.length;
    if (total === 0 || this.progressIndex <= 0 && this.subT === 0) {
      if (total > 0 && this.progressIndex === 0 && this.subT > 0) {
        const s = this.segments[0];
        this._head.x = s.x1 + (s.x2 - s.x1) * this.subT;
        this._head.y = s.y1 + (s.y2 - s.y1) * this.subT;
        this._head.laser = s.laser;
        this._head.power = s.power;
        this._head.color = s.color;
      } else {
        this._head.x = 0;
        this._head.y = 0;
        this._head.laser = false;
        this._head.power = 0;
      }
      return;
    }

    if (this.progressIndex >= total) {
      const last = this.segments[total - 1];
      this._head.x = last.x2;
      this._head.y = last.y2;
      this._head.laser = false;
      this._head.power = 0;
      return;
    }

    const seg = this.segments[this.progressIndex];
    this._head.x = seg.x1 + (seg.x2 - seg.x1) * this.subT;
    this._head.y = seg.y1 + (seg.y2 - seg.y1) * this.subT;
    this._head.laser = seg.laser;
    this._head.power = seg.power;
    this._head.color = seg.color;
  }

  _notifyState() {
    if (typeof this.onStateChange === 'function') {
      this.onStateChange(this.playing);
    }
  }

  _spawnSpark(mx, my) {
    if (this._sparks.length > 60) this._sparks.shift();
    const angle = Math.random() * Math.PI * 2;
    const speed = 25 + Math.random() * 75;
    this._sparks.push({
      x: mx,
      y: my,
      z: 0.5,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      vz: 35 + Math.random() * 65,
      life: 1.0,
      decay: 2.2 + Math.random() * 2.0
    });
  }

  _updateSparks(dt) {
    for (let i = this._sparks.length - 1; i >= 0; i--) {
      const sp = this._sparks[i];
      sp.x += sp.vx * dt;
      sp.y += sp.vy * dt;
      sp.z += sp.vz * dt;
      sp.vz -= 220 * dt; // gravidade
      if (sp.z < 0) {
        sp.z = 0;
        sp.vz = -sp.vz * 0.35;
      }
      sp.life -= sp.decay * dt;
      if (sp.life <= 0) {
        this._sparks.splice(i, 1);
      }
    }
  }

  _bindEvents() {
    this._onPointerDown = (e) => {
      e.preventDefault();
      this._drag.active = true;
      this._drag.mode = (e.button === 2 || e.shiftKey) ? 'pan' : 'orbit';
      this._drag.lastX = e.clientX;
      this._drag.lastY = e.clientY;
      this.canvas.setPointerCapture?.(e.pointerId);
    };

    this._onPointerMove = (e) => {
      if (!this._drag.active) return;
      const dx = e.clientX - this._drag.lastX;
      const dy = e.clientY - this._drag.lastY;
      this._drag.lastX = e.clientX;
      this._drag.lastY = e.clientY;

      if (this._drag.mode === 'orbit') {
        this.camera.yaw -= dx * 0.0075;
        this.camera.pitch = Math.max(0.12, Math.min(1.48, this.camera.pitch + dy * 0.0075));
      } else {
        const panScale = this.camera.distance * 0.0014;
        this.camera.panX += dx * panScale;
        this.camera.panY -= dy * panScale;
      }
      if (!this.playing) this.render();
    };

    this._onPointerUp = (e) => {
      this._drag.active = false;
      this.canvas.releasePointerCapture?.(e.pointerId);
    };

    this._onWheel = (e) => {
      e.preventDefault();
      const maxDim = Math.max(this.machine.width || 400, this.machine.height || 400);
      const factor = e.deltaY > 0 ? 1.1 : 0.9;
      this.camera.distance = Math.max(maxDim * 0.35, Math.min(maxDim * 4.5, this.camera.distance * factor));
      if (!this.playing) this.render();
    };

    this._onContextMenu = (e) => e.preventDefault();

    this._onResize = () => this.resize();

    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    window.addEventListener('pointermove', this._onPointerMove);
    window.addEventListener('pointerup', this._onPointerUp);
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
    this.canvas.addEventListener('contextmenu', this._onContextMenu);
    window.addEventListener('resize', this._onResize);

    if (typeof ResizeObserver !== 'undefined') {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(this.canvas);
    }
  }

  _unbindEvents() {
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    window.removeEventListener('pointermove', this._onPointerMove);
    window.removeEventListener('pointerup', this._onPointerUp);
    this.canvas.removeEventListener('wheel', this._onWheel);
    this.canvas.removeEventListener('contextmenu', this._onContextMenu);
    window.removeEventListener('resize', this._onResize);
    if (this._ro) {
      this._ro.disconnect();
      this._ro = null;
    }
  }

  // ==================== PROJEÇÃO 3D ====================

  _buildCameraParams() {
    const W = this.machine.width;
    const H = this.machine.height;
    const cy = Math.cos(this.camera.yaw);
    const sy = Math.sin(this.camera.yaw);
    const cp = Math.cos(this.camera.pitch);
    const sp = Math.sin(this.camera.pitch);
    const fov = Math.min(this._viewW, this._viewH) * 1.15;
    return {
      halfW: W * 0.5,
      halfH: H * 0.5,
      cy, sy, cp, sp,
      dist: this.camera.distance,
      panX: this.camera.panX,
      panY: this.camera.panY,
      cx: this._viewW * 0.5,
      cyScreen: this._viewH * 0.54,
      fov
    };
  }

  // Transforma para espaço da câmera { cx, cy, depth } antes da projeção
  _toCamSpace(mx, my, mz, cam) {
    const wx = mx - cam.halfW;
    const wy = my - cam.halfH;
    const wz = mz;
    const x1 = wx * cam.cy - wy * cam.sy;
    const y1 = wx * cam.sy + wy * cam.cy;
    const depth = y1 * cam.cp - wz * cam.sp + cam.dist;
    const up = y1 * cam.sp + wz * cam.cp;
    return { x: x1 + cam.panX, y: up + cam.panY, depth };
  }

  _camToScreen(cPt, cam) {
    const inv = cam.fov / cPt.depth;
    return {
      x: cam.cx + cPt.x * inv,
      y: cam.cyScreen - cPt.y * inv,
      depth: cPt.depth,
      scale: inv
    };
  }

  // Converte coordenadas da máquina (mx, my, mz) -> { x, y, depth }
  _project(mx, my, mz, cam) {
    const cPt = this._toCamSpace(mx, my, mz, cam);
    if (cPt.depth <= 12) return null;
    return this._camToScreen(cPt, cam);
  }

  // Clipping contra plano próximo (depth >= near) para caixas grandes não sumirem no zoom
  _clipPolyNear(pts, near = 15) {
    if (!pts.length) return [];
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const curr = pts[i];
      const prev = pts[(i + pts.length - 1) % pts.length];
      const currIn = curr.depth >= near;
      const prevIn = prev.depth >= near;
      if (currIn !== prevIn) {
        const t = (near - prev.depth) / (curr.depth - prev.depth || 1e-6);
        out.push({
          x: prev.x + (curr.x - prev.x) * t,
          y: prev.y + (curr.y - prev.y) * t,
          depth: near
        });
      }
      if (currIn) out.push(curr);
    }
    return out;
  }

  // ==================== RENDERIZAÇÃO PRINCIPAL ====================

  render() {
    if (this._destroyed || !this.ctx) return;
    const ctx = this.ctx;
    const w = this._viewW;
    const h = this._viewH;

    ctx.save();
    ctx.scale(this._dpr, this._dpr);

    // Fundo estúdio escuro com vinheta
    const bg = ctx.createRadialGradient(w * 0.5, h * 0.45, 20, w * 0.5, h * 0.5, Math.max(w, h) * 0.75);
    bg.addColorStop(0, '#161b26');
    bg.addColorStop(1, '#090b10');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const cam = this._buildCameraParams();

    // 1. Grade do piso (z = -24)
    this._drawFloorGrid(ctx, cam);

    // 2. Estrutura base da máquina + mesa colmeia (ordenado por profundidade)
    this._drawMachineBaseAndBed(ctx, cam);

    // 3. Chapa de MDF 3D (topo em z = 0, espessura 6mm)
    this._drawMdfBoard(ctx, cam);

    // 4. Traços gravados/cortados progressivamente na superfície do MDF
    this._drawBurnedSegments(ctx, cam);

    // 5. Pórtico móvel Y e Cabeçote móvel X (ordenados por profundidade)
    this._drawGantryAndHead(ctx, cam);

    // 6. Feixe laser ativo + brilho de queima + faíscas
    this._drawLaserAndSparks(ctx, cam);

    // 7. HUD sutil de coordenadas / controles
    this._drawOverlayInfo(ctx, w, h);

    ctx.restore();
  }

  _drawFloorGrid(ctx, cam) {
    const W = this.machine.width;
    const H = this.machine.height;
    const pad = 120;
    const step = 50;
    const z = -22;

    ctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();

    for (let x = -pad; x <= W + pad; x += step) {
      const p1 = this._project(x, -pad, z, cam);
      const p2 = this._project(x, H + pad, z, cam);
      if (p1 && p2) {
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
      }
    }
    for (let y = -pad; y <= H + pad; y += step) {
      const p1 = this._project(-pad, y, z, cam);
      const p2 = this._project(W + pad, y, z, cam);
      if (p1 && p2) {
        ctx.moveTo(p1.x, p1.y);
        ctx.lineTo(p2.x, p2.y);
      }
    }
    ctx.stroke();
  }

  _drawBox(ctx, cam, x0, y0, z0, x1, y1, z1, colors) {
    const vc = [
      this._toCamSpace(x0, y0, z0, cam), // 0: minX, minY, minZ
      this._toCamSpace(x1, y0, z0, cam), // 1: maxX, minY, minZ
      this._toCamSpace(x1, y1, z0, cam), // 2: maxX, maxY, minZ
      this._toCamSpace(x0, y1, z0, cam), // 3: minX, maxY, minZ
      this._toCamSpace(x0, y0, z1, cam), // 4: minX, minY, maxZ
      this._toCamSpace(x1, y0, z1, cam), // 5: maxX, minY, maxZ
      this._toCamSpace(x1, y1, z1, cam), // 6: maxX, maxY, maxZ
      this._toCamSpace(x0, y1, z1, cam)  // 7: minX, maxY, maxZ
    ];

    const faces = [
      { idx: [4, 5, 6, 7], color: colors.top || '#475569', stroke: colors.stroke },    // topo (+Z)
      { idx: [0, 3, 2, 1], color: colors.bottom || '#1e293b', stroke: colors.stroke }, // base (-Z)
      { idx: [0, 1, 5, 4], color: colors.front || '#334155', stroke: colors.stroke },  // frente (-Y)
      { idx: [2, 3, 7, 6], color: colors.back || '#1e293b', stroke: colors.stroke },   // trás (+Y)
      { idx: [0, 4, 7, 3], color: colors.left || '#283548', stroke: colors.stroke },   // esquerda (-X)
      { idx: [1, 2, 6, 5], color: colors.right || '#283548', stroke: colors.stroke }   // direita (+X)
    ];

    const visible = [];
    for (const f of faces) {
      const clippedCam = this._clipPolyNear(f.idx.map(i => vc[i]), 15);
      if (clippedCam.length < 3) continue;
      const pts = clippedCam.map(cp => this._camToScreen(cp, cam));
      const cross = (pts[1].x - pts[0].x) * (pts[2].y - pts[0].y) - (pts[1].y - pts[0].y) * (pts[2].x - pts[0].x);
      if (cross >= 0) continue; // face oculta

      const avgDepth = clippedCam.reduce((s, p) => s + p.depth, 0) / clippedCam.length;
      visible.push({ f, pts, avgDepth });
    }

    visible.sort((a, b) => b.avgDepth - a.avgDepth);

    for (const item of visible) {
      const pts = item.pts;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
      ctx.closePath();
      ctx.fillStyle = item.f.color;
      ctx.fill();
      if (item.f.stroke) {
        ctx.strokeStyle = item.f.stroke;
        ctx.lineWidth = 0.8;
        ctx.stroke();
      }
    }
  }

  _drawMachineBaseAndBed(ctx, cam) {
    const W = this.machine.width;
    const H = this.machine.height;
    const m = 28; // margem da estrutura externa

    // Mesa colmeia (fundo metálico escuro em z = -12..-6)
    this._drawBox(ctx, cam, -6, -6, -14, W + 6, H + 6, -6.5, {
      top: '#141923',
      front: '#0f131b',
      back: '#0d1017',
      left: '#11161f',
      right: '#11161f',
      stroke: 'rgba(148,163,184,0.12)'
    });

    // Grade colmeia sutil sobre a mesa (z = -6.4)
    const pA = this._project(0, 0, -6.4, cam);
    const pB = this._project(W, 0, -6.4, cam);
    const pC = this._project(W, H, -6.4, cam);
    const pD = this._project(0, H, -6.4, cam);
    if (pA && pB && pC && pD) {
      ctx.strokeStyle = 'rgba(100, 116, 139, 0.22)';
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      const cell = Math.max(20, Math.round(Math.max(W, H) / 20));
      for (let x = 0; x <= W; x += cell) {
        const s = this._project(x, 0, -6.4, cam);
        const e = this._project(x, H, -6.4, cam);
        if (s && e) { ctx.moveTo(s.x, s.y); ctx.lineTo(e.x, e.y); }
      }
      for (let y = 0; y <= H; y += cell) {
        const s = this._project(0, y, -6.4, cam);
        const e = this._project(W, y, -6.4, cam);
        if (s && e) { ctx.moveTo(s.x, s.y); ctx.lineTo(e.x, e.y); }
      }
      ctx.stroke();
    }

    // 4 Trilhos / Perfil de Alumínio (ordenados por profundidade média)
    const frameColors = {
      top: '#334155',
      front: '#1e293b',
      back: '#161e2e',
      left: '#263347',
      right: '#263347',
      stroke: 'rgba(148,163,184,0.22)'
    };

    const rails = [
      { cx: W / 2, cy: -m / 2, box: [-m, -m, -20, W + m, -6, 6] },           // Frontal
      { cx: W / 2, cy: H + m / 2, box: [-m, H + 6, -20, W + m, H + m, 6] },   // Traseiro
      { cx: -m / 2, cy: H / 2, box: [-m, -6, -20, -6, H + 6, 10] },           // Esquerdo (trilho Y)
      { cx: W + m / 2, cy: H / 2, box: [W + 6, -6, -20, W + m, H + 6, 10] }   // Direito (trilho Y)
    ];

    rails.sort((a, b) => {
      const pa = this._project(a.cx, a.cy, -5, cam);
      const pb = this._project(b.cx, b.cy, -5, cam);
      return (pb ? pb.depth : 0) - (pa ? pa.depth : 0);
    });

    for (const r of rails) {
      this._drawBox(ctx, cam, ...r.box, frameColors);
    }

    // Detalhe de guias lineares brilhantes nos trilhos esquerdo e direito
    ctx.strokeStyle = 'rgba(203, 213, 225, 0.55)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    const l1 = this._project(-12, -4, 10.5, cam);
    const l2 = this._project(-12, H + 4, 10.5, cam);
    if (l1 && l2) { ctx.moveTo(l1.x, l1.y); ctx.lineTo(l2.x, l2.y); }
    const r1 = this._project(W + 12, -4, 10.5, cam);
    const r2 = this._project(W + 12, H + 4, 10.5, cam);
    if (r1 && r2) { ctx.moveTo(r1.x, r1.y); ctx.lineTo(r2.x, r2.y); }
    ctx.stroke();
  }

  _drawMdfBoard(ctx, cam) {
    const W = this.machine.width;
    const H = this.machine.height;

    // Chapa MDF 6mm (topo em z = 0, base em z = -6)
    this._drawBox(ctx, cam, 0, 0, -6, W, H, 0, {
      top: '#c99e6b',
      bottom: '#7c532c',
      front: '#926338',
      back: '#7a512b',
      left: '#865a31',
      right: '#865a31',
      stroke: 'rgba(69, 39, 14, 0.45)'
    });

    // Veios/textura sutil na superfície do MDF + marcador de origem (0,0)
    const p0 = this._project(0, 0, 0.1, cam);
    const px = this._project(Math.min(35, W * 0.15), 0, 0.1, cam);
    const py = this._project(0, Math.min(35, H * 0.15), 0.1, cam);
    if (p0 && px && py) {
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(239, 68, 68, 0.75)';
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(px.x, px.y);
      ctx.stroke();

      ctx.strokeStyle = 'rgba(34, 197, 94, 0.75)';
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(py.x, py.y);
      ctx.stroke();
    }
  }

  _drawBurnedSegments(ctx, cam) {
    const total = this.segments.length;
    if (total === 0) return;

    const endIdx = Math.min(total, this.progressIndex);
    const hasPartial = this.progressIndex < total && this.subT > 0;
    if (endIdx === 0 && !hasPartial) return;

    // Buckets por intensidade de queima no MDF para batching de alta performance
    const buckets = [
      { stroke: 'rgba(92, 56, 24, 0.55)', width: 1.0, pts: [] },   // 0: gravação leve (power <= 30)
      { stroke: 'rgba(58, 32, 12, 0.80)', width: 1.4, pts: [] },   // 1: gravação média (30 < power <= 60)
      { stroke: 'rgba(30, 15, 5, 0.92)', width: 1.8, pts: [] },    // 2: gravação forte (60 < power <= 85)
      { stroke: 'rgba(12, 6, 2, 0.98)', width: 2.2, pts: [] }      // 3: corte profundo (power > 85)
    ];

    const rapidPts = [];

    // Para jobs gigantes (> 12k segmentos), usa passo adaptativo apenas se usuário estiver orbitando
    const step = (this._drag.active && endIdx > 12000) ? Math.ceil(endIdx / 10000) : 1;

    for (let i = 0; i < endIdx; i += step) {
      const s = this.segments[i];
      if (!s.laser) {
        // Mostra apenas os últimos 80 movimentos rápidos para não poluir
        if (i >= endIdx - 80) {
          rapidPts.push(s.x1, s.y1, s.x2, s.y2);
        }
        continue;
      }

      const bIdx = s.power > 85 ? 3 : s.power > 60 ? 2 : s.power > 30 ? 1 : 0;
      buckets[bIdx].pts.push(s.x1, s.y1, s.x2, s.y2);
    }

    // Segmento parcial em andamento
    if (hasPartial) {
      const s = this.segments[this.progressIndex];
      const cx = s.x1 + (s.x2 - s.x1) * this.subT;
      const cy = s.y1 + (s.y2 - s.y1) * this.subT;
      if (s.laser) {
        const bIdx = s.power > 85 ? 3 : s.power > 60 ? 2 : s.power > 30 ? 1 : 0;
        buckets[bIdx].pts.push(s.x1, s.y1, cx, cy);
      } else {
        rapidPts.push(s.x1, s.y1, cx, cy);
      }
    }

    // Desenha movimentos rápidos recentes
    if (rapidPts.length > 0) {
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.28)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      for (let i = 0; i < rapidPts.length; i += 4) {
        const p1 = this._project(rapidPts[i], rapidPts[i + 1], 0.25, cam);
        const p2 = this._project(rapidPts[i + 2], rapidPts[i + 3], 0.25, cam);
        if (p1 && p2) {
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
        }
      }
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Desenha cada bucket de queima/corte no MDF (z = 0.12)
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    for (const b of buckets) {
      const pts = b.pts;
      if (pts.length === 0) continue;
      ctx.strokeStyle = b.stroke;
      ctx.lineWidth = b.width;
      ctx.beginPath();

      let lastX = NaN;
      let lastY = NaN;
      for (let i = 0; i < pts.length; i += 4) {
        const x1 = pts[i], y1 = pts[i + 1];
        const x2 = pts[i + 2], y2 = pts[i + 3];
        const p2 = this._project(x2, y2, 0.12, cam);
        if (!p2) {
          lastX = NaN;
          continue;
        }
        if (Math.abs(x1 - lastX) < 1e-3 && Math.abs(y1 - lastY) < 1e-3) {
          ctx.lineTo(p2.x, p2.y);
        } else {
          const p1 = this._project(x1, y1, 0.12, cam);
          if (!p1) {
            lastX = NaN;
            continue;
          }
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
        }
        lastX = x2;
        lastY = y2;
      }
      ctx.stroke();
    }
  }

  _drawGantryAndHead(ctx, cam) {
    const W = this.machine.width;
    const H = this.machine.height;
    const hx = Math.max(-5, Math.min(W + 5, this._head.x));
    const hy = Math.max(-5, Math.min(H + 5, this._head.y));

    const gantryColors = {
      top: '#475569',
      front: '#334155',
      back: '#1e293b',
      left: '#273447',
      right: '#273447',
      stroke: 'rgba(148,163,184,0.28)'
    };

    const carriageColors = {
      top: '#0f172a',
      front: '#1e293b',
      back: '#0f172a',
      left: '#162032',
      right: '#162032',
      stroke: 'rgba(56, 189, 248, 0.45)'
    };

    // Ordena os componentes do pórtico por profundidade para oclusão correta
    const parts = [
      // Carro lateral esquerdo no trilho Y
      {
        cx: -14, cy: hy, cz: 18,
        draw: () => this._drawBox(ctx, cam, -24, hy - 14, 10, -4, hy + 14, 30, carriageColors)
      },
      // Carro lateral direito no trilho Y
      {
        cx: W + 14, cy: hy, cz: 18,
        draw: () => this._drawBox(ctx, cam, W + 4, hy - 14, 10, W + 24, hy + 14, 30, carriageColors)
      },
      // Barra do pórtico X (atravessa toda a máquina)
      {
        cx: W * 0.5, cy: hy, cz: 26,
        draw: () => this._drawBox(ctx, cam, -12, hy - 7, 20, W + 12, hy + 7, 32, gantryColors)
      },
      // Cabeçote do laser (módulo + dissipador + bico)
      {
        cx: hx, cy: hy, cz: 20,
        draw: () => {
          // Bloco do cabeçote
          this._drawBox(ctx, cam, hx - 11, hy - 11, 14, hx + 11, hy + 11, 38, carriageColors);
          // Bico / Lente cônica apontando para z = 8
          this._drawBox(ctx, cam, hx - 4, hy - 4, 8, hx + 4, hy + 4, 14, {
            top: '#64748b',
            front: '#475569',
            back: '#334155',
            left: '#3f4e63',
            right: '#3f4e63',
            stroke: 'rgba(226,232,240,0.4)'
          });
        }
      }
    ];

    parts.sort((a, b) => {
      const pa = this._project(a.cx, a.cy, a.cz, cam);
      const pb = this._project(b.cx, b.cy, b.cz, cam);
      return (pb ? pb.depth : 0) - (pa ? pa.depth : 0);
    });

    for (const part of parts) {
      part.draw();
    }
  }

  _drawLaserAndSparks(ctx, cam) {
    const hx = this._head.x;
    const hy = this._head.y;

    // Feixe ativo quando laser === true
    if (this._head.laser) {
      const nozzle = this._project(hx, hy, 8, cam);
      const hit = this._project(hx, hy, 0.2, cam);

      if (nozzle && hit) {
        const pwrNorm = Math.max(0.2, Math.min(1, (this._head.power || 50) / 100));

        // Halo na superfície do MDF
        const glowRadius = (10 + pwrNorm * 14) * Math.max(0.5, hit.scale * 0.45);
        const grad = ctx.createRadialGradient(hit.x, hit.y, 1, hit.x, hit.y, glowRadius);
        grad.addColorStop(0, 'rgba(255, 255, 255, 0.95)');
        grad.addColorStop(0.25, 'rgba(251, 146, 60, 0.85)');
        grad.addColorStop(0.6, 'rgba(56, 189, 248, 0.35)');
        grad.addColorStop(1, 'rgba(56, 189, 248, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(hit.x, hit.y, glowRadius, 0, Math.PI * 2);
        ctx.fill();

        // Halo externo do feixe (ciano/violeta)
        ctx.strokeStyle = `rgba(56, 189, 248, ${0.45 + pwrNorm * 0.4})`;
        ctx.lineWidth = 4 + pwrNorm * 3;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.moveTo(nozzle.x, nozzle.y);
        ctx.lineTo(hit.x, hit.y);
        ctx.stroke();

        // Núcleo branco intenso do feixe
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.5 + pwrNorm * 1.2;
        ctx.beginPath();
        ctx.moveTo(nozzle.x, nozzle.y);
        ctx.lineTo(hit.x, hit.y);
        ctx.stroke();
      }
    }

    // Faíscas 3D
    if (this._sparks.length > 0) {
      for (const sp of this._sparks) {
        const p = this._project(sp.x, sp.y, sp.z, cam);
        if (!p) continue;
        const alpha = Math.max(0, Math.min(1, sp.life));
        const r = Math.max(1.0, 2.4 * alpha);
        ctx.fillStyle = alpha > 0.5
          ? `rgba(254, 240, 138, ${alpha})`
          : `rgba(249, 115, 22, ${alpha})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  _drawOverlayInfo(ctx, w, h) {
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    ctx.fillStyle = 'rgba(203, 213, 225, 0.72)';
    ctx.textAlign = 'left';
    const status = this._head.laser ? `LASER ON (${Math.round(this._head.power)}%)` : 'RAPID / IDLE';
    ctx.fillText(
      `X: ${this._head.x.toFixed(1)}mm  Y: ${this._head.y.toFixed(1)}mm  |  ${status}  |  ${this.progressIndex}/${this.segments.length}`,
      14,
      h - 14
    );

    ctx.textAlign = 'right';
    ctx.fillStyle = 'rgba(148, 163, 184, 0.55)';
    ctx.fillText('Arraste: Orbitar 3D  •  Shift/Botão Dir: Pan  •  Scroll: Zoom', w - 14, h - 14);
  }
}
