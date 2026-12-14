const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8090;
const ROOT = __dirname;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

function getServerAIProvider() {
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.GROQ_API_KEY) return 'groq';
  if (process.env.OPENAI_API_KEY) return 'openai';
  return null;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 2e6) reject(new Error('Payload muito grande'));
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); }
      catch (e) { reject(e); }
    });
  });
}

async function handleAIProxy(req, res) {
  try {
    const body = await readJsonBody(req);
    const provider = body.provider && body.provider !== 'server' ? body.provider : getServerAIProvider();
    if (!provider) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Nenhuma API Key configurada no servidor (GEMINI_API_KEY / GROQ_API_KEY / OPENAI_API_KEY).' }));
      return;
    }

    const messages = Array.isArray(body.messages) ? body.messages : [];
    const systemPrompt = body.systemPrompt || '';
    let replyText = '';

    if (provider === 'gemini') {
      const key = (body.apiKey || process.env.GEMINI_API_KEY || '').trim();
      const rawModel = (body.model || '').trim();
      const model = (!rawModel || rawModel === 'gemini-2.5-flash') ? 'gemini-3.5-flash-lite' : rawModel;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
      const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': key };

      const contents = messages.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content }]
      }));
      const r = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          systemInstruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
          contents,
          generationConfig: { responseMimeType: 'application/json' }
        })
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error?.message || `Gemini HTTP ${r.status}`);
      replyText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    } else {
      const key = body.apiKey || (provider === 'groq' ? process.env.GROQ_API_KEY : process.env.OPENAI_API_KEY);
      const endpoint = provider === 'groq'
        ? 'https://api.groq.com/openai/v1/chat/completions'
        : 'https://api.openai.com/v1/chat/completions';
      const model = body.model || (provider === 'groq' ? 'llama-3.3-70b-versatile' : 'gpt-4o-mini');
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model,
          messages: [
            ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
            ...messages
          ]
        })
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error?.message || `API HTTP ${r.status}`);
      replyText = data.choices?.[0]?.message?.content || '';
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: replyText }));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
}

async function handleAIImage(req, res) {
  try {
    const body = await readJsonBody(req);
    const prompt = (body.prompt || '').trim();
    if (!prompt) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Prompt vazio.' }));
      return;
    }

    const laserPrompt = `${prompt}, clean black and white vector line art silhouette on pure white background, high contrast, laser cutting and engraving ready, centered, crisp sharp edges, no gray shading`;
    const key = (body.apiKey || process.env.GEMINI_API_KEY || '').trim();
    let dataUrl = null;

    if (key) {
      try {
        const gUrl = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash-exp-image-generation:generateContent';
        const gr = await fetch(gUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: `Generate an image: ${laserPrompt}` }] }],
            generationConfig: { responseModalities: ['TEXT', 'IMAGE'] }
          })
        });
        if (gr.ok) {
          const gData = await gr.json();
          const parts = gData.candidates?.[0]?.content?.parts || [];
          const imgPart = parts.find(p => p.inlineData && p.inlineData.data);
          if (imgPart) {
            dataUrl = `data:${imgPart.inlineData.mimeType || 'image/png'};base64,${imgPart.inlineData.data}`;
          }
        }
      } catch {}
    }

    if (!dataUrl) {
      const seed = Math.floor(Math.random() * 999999);
      const pUrl = `https://image.pollinations.ai/prompt/${encodeURIComponent(laserPrompt)}?width=768&height=768&nologo=true&seed=${seed}`;
      const pr = await fetch(pUrl);
      if (!pr.ok) throw new Error(`Falha ao gerar imagem (${pr.status})`);
      const arr = await pr.arrayBuffer();
      const b64 = Buffer.from(arr).toString('base64');
      dataUrl = `data:image/png;base64,${b64}`;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ imageUrl: dataUrl }));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
}

// Ponte Local & Servidor MCP (Antigravity / Claude / ChatGPT -> CorteFree em tempo real)
const bridgeQueue = [];
let lastBedState = { shapesCount: 0, shapes: [], machine: { width: 400, height: 400 } };

const MCP_TOOLS = [
  {
    name: 'add_plate',
    description: 'Cria uma placa retangular em MDF com cantos arredondados opcionais, furo e texto gravado.',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number', description: 'Largura em mm' },
        height: { type: 'number', description: 'Altura em mm' },
        cornerRadius: { type: 'number', description: 'Raio dos cantos em mm' },
        text: { type: 'string', description: 'Texto opcional para gravar' },
        thicknessMm: { type: 'number', description: 'Espessura do MDF (3 ou 6)' }
      },
      required: ['width', 'height']
    }
  },
  {
    name: 'add_svg',
    description: 'Envia um SVG vetorial para a mesa do CorteFree em uma camada (cut, engrave_line ou engrave_fill).',
    inputSchema: {
      type: 'object',
      properties: {
        svg: { type: 'string' },
        role: { type: 'string', enum: ['cut', 'engrave_line', 'engrave_fill'] },
        x: { type: 'number' },
        y: { type: 'number' },
        w: { type: 'number' },
        h: { type: 'number' }
      },
      required: ['svg']
    }
  },
  {
    name: 'clear_bed',
    description: 'Limpa todos os objetos da mesa do CorteFree.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_bed_state',
    description: 'Retorna o estado atual da mesa e objetos no CorteFree.',
    inputSchema: { type: 'object', properties: {} }
  }
];

async function handleMCP(req, res) {
  try {
    const rpc = await readJsonBody(req);
    const id = rpc.id ?? null;
    let result = {};

    if (rpc.method === 'initialize') {
      result = {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'cortefree-mcp', version: '1.0.0' }
      };
    } else if (rpc.method === 'tools/list') {
      result = { tools: MCP_TOOLS };
    } else if (rpc.method === 'tools/call') {
      const { name, arguments: args = {} } = rpc.params || {};
      if (name === 'get_bed_state') {
        result = { content: [{ type: 'text', text: JSON.stringify(lastBedState) }] };
      } else if (name === 'clear_bed') {
        bridgeQueue.push({ action: 'clear' });
        result = { content: [{ type: 'text', text: 'Mesa limpa na fila.' }] };
      } else if (name === 'add_plate') {
        const w = Number(args.width) || 200;
        const h = Number(args.height) || 100;
        const r = Number(args.cornerRadius) || 10;
        const thick = Number(args.thicknessMm) === 6 ? 6 : 3;
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="0" y="0" width="${w}" height="${h}" rx="${r}" /></svg>`;
        const items = [{ role: 'cut', label: 'Placa', svg, x: 30, y: 30, w, h }];
        if (args.text) {
          items.push({ role: 'engrave_fill', label: 'Texto', text: String(args.text), x: 45, y: 30 + h * 0.35, w: Math.max(20, w - 30), h: Math.max(12, h * 0.3) });
        }
        bridgeQueue.push({
          action: 'apply_design',
          design: {
            material: `MDF ${thick}mm`,
            cutPreset: thick === 6 ? { speed: 150, maxPower: 95, passes: 4, kerf: 0.12 } : { speed: 240, maxPower: 90, passes: 2, kerf: 0.1 },
            engraveFillPreset: { speed: 2500, maxPower: 45, passes: 1, interval: 0.12 },
            items
          }
        });
        result = { content: [{ type: 'text', text: `Placa ${w}x${h}mm (MDF ${thick}mm) enviada para a mesa do CorteFree.` }] };
      } else if (name === 'add_svg') {
        bridgeQueue.push({
          action: 'apply_design',
          design: { items: [{ role: args.role || 'cut', svg: args.svg, x: args.x ?? 30, y: args.y ?? 30, w: args.w, h: args.h }] }
        });
        result = { content: [{ type: 'text', text: 'SVG enviado para a mesa do CorteFree.' }] };
      }
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: err.message } }));
  }
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (urlPath === '/mcp' && req.method === 'POST') {
    handleMCP(req, res);
    return;
  }

  if (urlPath === '/api/bridge/push' && req.method === 'POST') {
    readJsonBody(req).then(payload => {
      bridgeQueue.push(payload);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, queued: bridgeQueue.length }));
    }).catch(e => {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    });
    return;
  }

  if (urlPath === '/api/bridge/poll' && req.method === 'GET') {
    const items = bridgeQueue.splice(0, bridgeQueue.length);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ items }));
    return;
  }

  if (urlPath === '/api/bridge/state') {
    if (req.method === 'POST') {
      readJsonBody(req).then(st => {
        lastBedState = st;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      }).catch(() => { res.writeHead(400); res.end(); });
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(lastBedState));
    }
    return;
  }

  if (urlPath === '/api/ai/status' && req.method === 'GET') {
    const provider = getServerAIProvider();
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ configured: Boolean(provider), provider }));
    return;
  }

  if (urlPath === '/api/ai' && req.method === 'POST') {
    handleAIProxy(req, res);
    return;
  }

  if (urlPath === '/api/ai/image' && req.method === 'POST') {
    handleAIImage(req, res);
    return;
  }

  let filePath = path.join(ROOT, urlPath === '/' ? 'index.html' : urlPath);

  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store, no-cache, must-revalidate'
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

server.listen(PORT, () => {
  console.log(`CorteFree rodando em http://localhost:${PORT}`);
});
