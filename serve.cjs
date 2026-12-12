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

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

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
