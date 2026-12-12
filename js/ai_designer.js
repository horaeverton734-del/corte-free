// Assistente IA Conversacional do CorteFree (estilo cook45 / ChatGPT / Gemini)
// Suporta:
// - Proxy do servidor (/api/ai com GEMINI_API_KEY / GROQ_API_KEY / OPENAI_API_KEY no Render)
// - Chave própria no navegador (Gemini / OpenAI / Groq / Ollama local)
// - Modo Offline Paramétrico (sem internet)

export function loadAIConfig() {
  try {
    const raw = localStorage.getItem('cortefree_ai_config');
    if (raw) return JSON.parse(raw);
  } catch {}
  return { provider: 'auto', apiKey: '', model: '', askOnStart: true };
}

export function saveAIConfig(cfg) {
  localStorage.setItem('cortefree_ai_config', JSON.stringify(cfg));
}

export async function checkServerAIStatus() {
  try {
    const r = await fetch('/api/ai/status');
    if (!r.ok) return { configured: false, provider: null };
    return await r.json();
  } catch {
    return { configured: false, provider: null };
  }
}

export async function generateAIImage(promptText, config) {
  const res = await fetch('/api/ai/image', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: promptText, apiKey: config?.apiKey || '' })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
  return data.imageUrl;
}

export async function askAIDesigner(promptText, config, chatHistory = []) {
  const cfg = config || loadAIConfig();
  let provider = cfg.provider || 'auto';

  if (provider === 'auto') {
    const srv = await checkServerAIStatus();
    if (srv.configured) {
      return await generateViaServerProxy(promptText, chatHistory, 'server', '', '');
    }
    if (cfg.apiKey) {
      provider = 'gemini';
    } else {
      return generateOfflineChatOrDesign(promptText);
    }
  }

  if (provider === 'offline') {
    return generateOfflineChatOrDesign(promptText);
  }

  if (provider === 'server') {
    return await generateViaServerProxy(promptText, chatHistory, 'server', '', '');
  }

  if (provider === 'ollama') {
    return await generateDirectClient(promptText, chatHistory, { ...cfg, provider });
  }

  if (!cfg.apiKey) {
    const srv = await checkServerAIStatus();
    if (srv.configured) {
      return await generateViaServerProxy(promptText, chatHistory, 'server', '', '');
    }
    return generateOfflineChatOrDesign(promptText);
  }

  return await generateDirectClient(promptText, chatHistory, { ...cfg, provider });
}

// ==================== SYSTEM PROMPT CONVERSACIONAL ====================

const SYSTEM_PROMPT = `Você é o assistente técnico e designer do CorteFree (estilo cook45: direto, parceiro, técnico em corte e gravação a laser em MDF/GRBL).
Você conversa normalmente em português sobre qualquer dúvida de laser, MDF, potência, velocidade, GRBL, ou cria/ajusta desenhos vetoriais quando o usuário pedir uma peça.

Responda SEMPRE com um JSON válido (sem markdown, sem \`\`\`json) neste formato:
{
  "reply": "Sua resposta conversacional direta em português (pode responder dúvidas ou explicar a peça criada)",
  "material": "MDF 3mm",
  "cutPreset": { "speed": 240, "maxPower": 90, "passes": 2, "kerf": 0.1 },
  "engraveFillPreset": { "speed": 2500, "maxPower": 45, "passes": 1, "interval": 0.12 },
  "engraveLinePreset": { "speed": 1200, "maxPower": 35, "passes": 1 },
  "items": []
}

Quando o usuário pedir para criar, desenhar ou modificar uma peça:
- Preencha "items" com objetos { "role": "cut" | "engrave_fill" | "engrave_line", "label": "...", "svg": "<svg xmlns=\\"http://www.w3.org/2000/svg\\" viewBox=\\"0 0 W H\\">...</svg>", "x": 30, "y": 30, "w": 200, "h": 150 } ou { "role": "engrave_fill", "label": "Texto", "text": "...", "x": 50, "y": 60, "w": 120, "h": 22 }.
- Nunca use <text> dentro do SVG; para textos use item com campo "text".
- Quando for apenas conversa/pergunta (sem pedido de desenho), deixe "items": [].`;

function parseAIJsonResponse(rawText) {
  const cleaned = (rawText || '').replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed.reply === 'string') return parsed;
  } catch {}
  return { reply: rawText || 'Não entendi, pode repetir?', items: [] };
}

async function generateViaServerProxy(promptText, chatHistory, provider, apiKey, model) {
  const messages = [
    ...chatHistory.slice(-10),
    { role: 'user', content: promptText }
  ];
  const res = await fetch('/api/ai', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider, apiKey, model, systemPrompt: SYSTEM_PROMPT, messages })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Erro HTTP ${res.status}`);
  return parseAIJsonResponse(data.text);
}

async function generateDirectClient(promptText, chatHistory, config) {
  const messages = [
    ...chatHistory.slice(-10),
    { role: 'user', content: promptText }
  ];
  let rawText = '';

  if (config.provider === 'gemini') {
    const key = (config.apiKey || '').trim();
    const rawModel = (config.model || '').trim();
    const model = (!rawModel || rawModel === 'gemini-2.5-flash') ? 'gemini-3.5-flash-lite' : rawModel;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const headers = { 'Content-Type': 'application/json', 'x-goog-api-key': key };

    const contents = messages.map(m => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }]
    }));
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        generationConfig: { responseMimeType: 'application/json' }
      })
    });
    if (!res.ok) throw new Error(`Erro Gemini (${res.status}): ${await res.text()}`);
    const data = await res.json();
    rawText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
  } else {
    const endpoint = config.provider === 'groq'
      ? 'https://api.groq.com/openai/v1/chat/completions'
      : config.provider === 'ollama'
        ? 'http://localhost:11434/v1/chat/completions'
        : 'https://api.openai.com/v1/chat/completions';
    const model = config.model || (config.provider === 'groq' ? 'llama-3.3-70b-versatile' : config.provider === 'ollama' ? 'llama3.1' : 'gpt-4o-mini');
    const headers = { 'Content-Type': 'application/json' };
    if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages]
      })
    });
    if (!res.ok) throw new Error(`Erro API (${res.status}): ${await res.text()}`);
    const data = await res.json();
    rawText = data.choices?.[0]?.message?.content || '';
  }

  return parseAIJsonResponse(rawText);
}

// ==================== MODO OFFLINE (CHAT + PARAMÉTRICO) ====================

function extractDims(text, defW, defH) {
  const m = text.match(/(\d+(?:[.,]\d+)?)\s*[x×*]\s*(\d+(?:[.,]\d+)?)/i);
  if (m) {
    return {
      w: Math.max(20, Math.min(400, parseFloat(m[1].replace(',', '.')))),
      h: Math.max(20, Math.min(400, parseFloat(m[2].replace(',', '.')))),
    };
  }
  return { w: defW, h: defH };
}

function extractMdfThickness(text) {
  return /6\s*mm/i.test(text) ? 6 : 3;
}

function extractCustomText(text) {
  const quoted = text.match(/["']([^"']+)["']/);
  if (quoted) return quoted[1];
  const named = text.match(/(?:nome|escrito|texto|frase)\s+([A-Za-zÀ-ÿ0-9\s]{2,24})/i);
  if (named) return named[1].trim();
  return null;
}

function generateOfflineChatOrDesign(promptText) {
  const lower = promptText.toLowerCase();

  // Respostas rápidas de conversa quando não é pedido de desenho
  if (!/faz|cria|desenha|gera|petisqueira|chaveiro|porta[\s-]?copo|mandala|placa|letreiro|quadrado|caixa/i.test(lower)) {
    if (/oi|olá|ola|bom dia|boa tarde|boa noite|e ai|e aí/i.test(lower)) {
      return { reply: 'E aí! Tô no Modo Offline agora — posso gerar petisqueira controle, chaveiro, porta-copos ou placa em MDF, ou se você colocar uma chave Gemini/Groq em ⚙ Config (ou no Render), a gente conversa livre igual ao ChatGPT/Gemini!', items: [] };
    }
    if (/velocidade|potencia|potência|parametro|parâmetro|mdf/i.test(lower)) {
      return { reply: 'Referência rápida para MDF (laser diodo):\n- **MDF 3mm Corte:** 240 mm/min | 90% | 2 passadas\n- **MDF 6mm Corte:** 150 mm/min | 95% | 4 passadas\n- **Gravação Fill:** 2500 mm/min | 45% | 1 passada\n*(Use o botão "Teste MDF" na barra superior para calibrar na sua máquina).*', items: [] };
    }
    return { reply: 'No momento estou no **Modo Offline Paramétrico** (sem chave de IA generativa conectada). Me peça uma peça (ex: *"petisqueira controle"*, *"chaveiro com nome João"*, *"placa Oficina"*) ou adicione sua chave gratuita do Gemini/Groq em **⚙ Config** (ou `GEMINI_API_KEY` no Render) pra conversar livremente!', items: [] };
  }

  const thickness = extractMdfThickness(lower);
  const matLabel = thickness === 6 ? 'MDF 6mm' : 'MDF 3mm';
  const cutPreset = thickness === 6
    ? { speed: 150, maxPower: 95, passes: 4, kerf: 0.12 }
    : { speed: 240, maxPower: 90, passes: 2, kerf: 0.10 };

  if (/petisqueira|controle|gamepad|joystick|game/i.test(lower)) {
    const { w, h } = extractDims(lower, 260, 170);
    const svgCut = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><path d="M ${w * 0.22} ${h * 0.12} L ${w * 0.78} ${h * 0.12} C ${w * 0.94} ${h * 0.12}, ${w * 0.98} ${h * 0.45}, ${w * 0.94} ${h * 0.78} C ${w * 0.90} ${h * 0.95}, ${w * 0.76} ${h * 0.92}, ${w * 0.68} ${h * 0.72} L ${w * 0.32} ${h * 0.72} C ${w * 0.24} ${h * 0.92}, ${w * 0.10} ${h * 0.95}, ${w * 0.06} ${h * 0.78} C ${w * 0.02} ${h * 0.45}, ${w * 0.06} ${h * 0.12}, ${w * 0.22} ${h * 0.12} Z" /></svg>`;
    const svgDivs = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="${w * 0.34}" y="${h * 0.20}" width="${w * 0.32}" height="${h * 0.36}" rx="8" /><circle cx="${w * 0.20}" cy="${h * 0.42}" r="${Math.min(w, h) * 0.15}" /><circle cx="${w * 0.80}" cy="${h * 0.42}" r="${Math.min(w, h) * 0.15}" /></svg>`;
    const svgEngrave = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="${w * 0.18}" y="${h * 0.34}" width="${w * 0.04}" height="${h * 0.16}" /><rect x="${w * 0.14}" y="${h * 0.39}" width="${w * 0.12}" height="${h * 0.06}" /><circle cx="${w * 0.80}" cy="${h * 0.35}" r="${w * 0.02}" /><circle cx="${w * 0.85}" cy="${h * 0.42}" r="${w * 0.02}" /><circle cx="${w * 0.80}" cy="${h * 0.49}" r="${w * 0.02}" /><circle cx="${w * 0.75}" cy="${h * 0.42}" r="${w * 0.02}" /></svg>`;
    return {
      reply: `Petisqueira Controle de Videogame (${w}×${h} mm) pronta para ${matLabel}!`,
      material: matLabel, cutPreset,
      engraveFillPreset: { speed: 2500, maxPower: 45, passes: 1, interval: 0.12 },
      engraveLinePreset: { speed: 1200, maxPower: 40, passes: 1 },
      items: [
        { role: 'cut', label: 'Contorno Controle', svg: svgCut, x: 30, y: 30, w, h },
        { role: 'engrave_line', label: 'Divisórias', svg: svgDivs, x: 30 + w * 0.13, y: 30 + h * 0.25, w: w * 0.74, h: h * 0.45 },
        { role: 'engrave_fill', label: 'Botões', svg: svgEngrave, x: 30 + w * 0.14, y: 30 + h * 0.33, w: w * 0.73, h: h * 0.22 }
      ]
    };
  }

  if (/chaveiro|tag|pingente/i.test(lower)) {
    const { w, h } = extractDims(lower, 70, 32);
    const labelText = extractCustomText(promptText) || 'CorteFree';
    const svgCut = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="0" y="0" width="${w}" height="${h}" rx="${h * 0.35}" /><circle cx="${h * 0.32}" cy="${h / 2}" r="${h * 0.12}" /></svg>`;
    return {
      reply: `Chaveiro (${w}×${h} mm) com texto "${labelText}" pronto para ${matLabel}!`,
      material: matLabel, cutPreset,
      engraveFillPreset: { speed: 2400, maxPower: 45, passes: 1, interval: 0.1 },
      items: [
        { role: 'cut', label: 'Corpo + Furo', svg: svgCut, x: 40, y: 40, w, h },
        { role: 'engrave_fill', label: 'Texto', text: labelText, x: 40 + h * 0.55, y: 40 + h * 0.28, w: w - h * 0.75, h: h * 0.44 }
      ]
    };
  }

  if (/porta[\s-]?copo|mandala|bolacha|descanso/i.test(lower)) {
    const { w, h } = extractDims(lower, 95, 95);
    const r = Math.min(w, h) / 2;
    const svgCut = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><circle cx="${w / 2}" cy="${h / 2}" r="${r}" /></svg>`;
    let petals = '';
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      petals += `<circle cx="${(w / 2 + Math.cos(a) * r * 0.42).toFixed(1)}" cy="${(h / 2 + Math.sin(a) * r * 0.42).toFixed(1)}" r="${(r * 0.32).toFixed(1)}" />`;
    }
    const svgGeo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><circle cx="${w / 2}" cy="${h / 2}" r="${r * 0.85}" />${petals}</svg>`;
    return {
      reply: `Porta-Copos Mandala (${w}×${h} mm) pronto para ${matLabel}!`,
      material: matLabel, cutPreset,
      engraveLinePreset: { speed: 1400, maxPower: 38, passes: 1 },
      items: [
        { role: 'cut', label: 'Corte Circular', svg: svgCut, x: 40, y: 40, w, h },
        { role: 'engrave_line', label: 'Mandala', svg: svgGeo, x: 40 + w * 0.08, y: 40 + h * 0.08, w: w * 0.84, h: h * 0.84 }
      ]
    };
  }

  const { w, h } = extractDims(lower, 200, 100);
  const labelText = extractCustomText(promptText) || 'BEM-VINDO';
  const svgCut = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="0" y="0" width="${w}" height="${h}" rx="10" /><circle cx="10" cy="${h / 2}" r="2.5" /><circle cx="${w - 10}" cy="${h / 2}" r="2.5" /></svg>`;
  const svgBorder = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="6" y="6" width="${w - 12}" height="${h - 12}" rx="7" /></svg>`;
  return {
    reply: `Placa Decorativa (${w}×${h} mm) com texto "${labelText}" pronta para ${matLabel}!`,
    material: matLabel, cutPreset,
    engraveFillPreset: { speed: 2400, maxPower: 45, passes: 1, interval: 0.12 },
    engraveLinePreset: { speed: 1200, maxPower: 35, passes: 1 },
    items: [
      { role: 'cut', label: 'Contorno + Furos', svg: svgCut, x: 30, y: 30, w, h },
      { role: 'engrave_line', label: 'Moldura', svg: svgBorder, x: 36, y: 36, w: w - 12, h: h - 12 },
      { role: 'engrave_fill', label: 'Texto', text: labelText, x: 55, y: 30 + h * 0.35, w: w - 50, h: h * 0.30 }
    ]
  };
}
