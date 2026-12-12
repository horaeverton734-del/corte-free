// Assistente IA Designer do CorteFree
// Suporta Modo Offline (gerador paramétrico inteligente) + Modo Online (Gemini / OpenAI / Groq / Ollama)

export function loadAIConfig() {
  try {
    const raw = localStorage.getItem('cortefree_ai_config');
    if (raw) return JSON.parse(raw);
  } catch {}
  return { provider: 'offline', apiKey: '', model: 'gemini-2.5-flash', askOnStart: true };
}

export function saveAIConfig(cfg) {
  localStorage.setItem('cortefree_ai_config', JSON.stringify(cfg));
}

export async function askAIDesigner(promptText, config) {
  if (!config || config.provider === 'offline' || (!config.apiKey && config.provider !== 'ollama')) {
    return generateOfflineDesign(promptText);
  }
  return await generateOnlineDesign(promptText, config);
}

// ==================== MODO OFFLINE (PARAMÉTRICO) ====================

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
  if (/6\s*mm/i.test(text)) return 6;
  return 3;
}

function extractCustomText(text) {
  const quoted = text.match(/["']([^"']+)["']/);
  if (quoted) return quoted[1];
  const named = text.match(/(?:nome|escrito|texto|frase)\s+([A-Za-zÀ-ÿ0-9\s]{2,24})/i);
  if (named) return named[1].trim();
  return null;
}

function generateOfflineDesign(promptText) {
  const lower = promptText.toLowerCase();
  const thickness = extractMdfThickness(lower);
  const matLabel = thickness === 6 ? 'MDF 6mm' : 'MDF 3mm';
  const cutPreset = thickness === 6
    ? { speed: 150, maxPower: 95, passes: 4, kerf: 0.12 }
    : { speed: 240, maxPower: 90, passes: 2, kerf: 0.10 };

  // 1. Petisqueira Controle de Videogame
  if (/petisqueira|controle|gamepad|joystick|game/i.test(lower)) {
    const { w, h } = extractDims(lower, 260, 170);
    const svgCut = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
        <path d="M ${w * 0.22} ${h * 0.12} L ${w * 0.78} ${h * 0.12}
                 C ${w * 0.94} ${h * 0.12}, ${w * 0.98} ${h * 0.45}, ${w * 0.94} ${h * 0.78}
                 C ${w * 0.90} ${h * 0.95}, ${w * 0.76} ${h * 0.92}, ${w * 0.68} ${h * 0.72}
                 L ${w * 0.32} ${h * 0.72}
                 C ${w * 0.24} ${h * 0.92}, ${w * 0.10} ${h * 0.95}, ${w * 0.06} ${h * 0.78}
                 C ${w * 0.02} ${h * 0.45}, ${w * 0.06} ${h * 0.12}, ${w * 0.22} ${h * 0.12} Z" />
      </svg>`;

    const svgDivs = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
        <rect x="${w * 0.34}" y="${h * 0.20}" width="${w * 0.32}" height="${h * 0.36}" rx="8" />
        <circle cx="${w * 0.20}" cy="${h * 0.42}" r="${Math.min(w, h) * 0.15}" />
        <circle cx="${w * 0.80}" cy="${h * 0.42}" r="${Math.min(w, h) * 0.15}" />
      </svg>`;

    const svgEngrave = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
        <rect x="${w * 0.18}" y="${h * 0.34}" width="${w * 0.04}" height="${h * 0.16}" />
        <rect x="${w * 0.14}" y="${h * 0.39}" width="${w * 0.12}" height="${h * 0.06}" />
        <circle cx="${w * 0.80}" cy="${h * 0.35}" r="${w * 0.02}" />
        <circle cx="${w * 0.85}" cy="${h * 0.42}" r="${w * 0.02}" />
        <circle cx="${w * 0.80}" cy="${h * 0.49}" r="${w * 0.02}" />
        <circle cx="${w * 0.75}" cy="${h * 0.42}" r="${w * 0.02}" />
      </svg>`;

    return {
      reply: `Criei uma **Petisqueira Controle de Videogame** (${w}×${h} mm) pronta para ${matLabel}:\n- **Corte Externo (C01):** Contorno do controle (${cutPreset.speed} mm/min, ${cutPreset.maxPower}%, ${cutPreset.passes}x)\n- **Divisórias Internas (C02):** 3 cavidades para petiscos\n- **Detalhes Gravados (C00):** D-Pad e 4 botões em Fill`,
      material: matLabel,
      cutPreset,
      engraveFillPreset: { speed: 2500, maxPower: 45, passes: 1, interval: 0.12 },
      engraveLinePreset: { speed: 1200, maxPower: 40, passes: 1 },
      items: [
        { role: 'cut', label: 'Contorno Controle', svg: svgCut, x: 30, y: 30, w, h },
        { role: 'engrave_line', label: 'Divisórias Petiscos', svg: svgDivs, x: 30 + w * 0.13, y: 30 + h * 0.25, w: w * 0.74, h: h * 0.45 },
        { role: 'engrave_fill', label: 'Botões / D-Pad', svg: svgEngrave, x: 30 + w * 0.14, y: 30 + h * 0.33, w: w * 0.73, h: h * 0.22 }
      ]
    };
  }

  // 2. Chaveiro / Tag Personalizado
  if (/chaveiro|tag|pingente/i.test(lower)) {
    const { w, h } = extractDims(lower, 70, 32);
    const labelText = extractCustomText(promptText) || 'CorteFree';
    const svgCut = `
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
        <rect x="0" y="0" width="${w}" height="${h}" rx="${h * 0.35}" />
        <circle cx="${h * 0.32}" cy="${h / 2}" r="${h * 0.12}" />
      </svg>`;
    return {
      reply: `Criei um **Chaveiro Personalizado** (${w}×${h} mm) com furo de 4mm e gravação "${labelText}" para ${matLabel}.`,
      material: matLabel,
      cutPreset,
      engraveFillPreset: { speed: 2400, maxPower: 45, passes: 1, interval: 0.1 },
      items: [
        { role: 'cut', label: 'Corpo + Furo', svg: svgCut, x: 40, y: 40, w, h },
        { role: 'engrave_fill', label: 'Texto', text: labelText, x: 40 + h * 0.55, y: 40 + h * 0.28, w: w - h * 0.75, h: h * 0.44 }
      ]
    };
  }

  // 3. Porta-Copos / Mandala Geométrica
  if (/porta[\s-]?copo|mandala|bolacha|descanso/i.test(lower)) {
    const { w, h } = extractDims(lower, 95, 95);
    const r = Math.min(w, h) / 2;
    const svgCut = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><circle cx="${w / 2}" cy="${h / 2}" r="${r}" /></svg>`;
    let petals = '';
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const cx = w / 2 + Math.cos(a) * (r * 0.42);
      const cy = h / 2 + Math.sin(a) * (r * 0.42);
      petals += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${(r * 0.32).toFixed(1)}" />`;
    }
    const svgGeo = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><circle cx="${w / 2}" cy="${h / 2}" r="${r * 0.85}" />${petals}</svg>`;
    return {
      reply: `Criei um **Porta-Copos Mandala** (${w}×${h} mm) para ${matLabel}, com corte circular e gravação geométrica.`,
      material: matLabel,
      cutPreset,
      engraveLinePreset: { speed: 1400, maxPower: 38, passes: 1 },
      items: [
        { role: 'cut', label: 'Corte Circular', svg: svgCut, x: 40, y: 40, w, h },
        { role: 'engrave_line', label: 'Mandala Interna', svg: svgGeo, x: 40 + w * 0.08, y: 40 + h * 0.08, w: w * 0.84, h: h * 0.84 }
      ]
    };
  }

  // 4. Padrão geral: Placa / Letreiro Decorativo
  const { w, h } = extractDims(lower, 200, 100);
  const labelText = extractCustomText(promptText) || 'BEM-VINDO';
  const svgCut = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
      <rect x="0" y="0" width="${w}" height="${h}" rx="10" />
      <circle cx="10" cy="${h / 2}" r="2.5" />
      <circle cx="${w - 10}" cy="${h / 2}" r="2.5" />
    </svg>`;
  const svgBorder = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect x="6" y="6" width="${w - 12}" height="${h - 12}" rx="7" /></svg>`;

  return {
    reply: `Criei uma **Placa Decorativa** (${w}×${h} mm) com texto "${labelText}" e furos de fixação para ${matLabel}.\n*(Dica: para criar formas totalmente livres por IA generativa, configure sua chave Gemini/OpenAI/Groq no botão ⚙ acima do chat).*`,
    material: matLabel,
    cutPreset,
    engraveFillPreset: { speed: 2400, maxPower: 45, passes: 1, interval: 0.12 },
    engraveLinePreset: { speed: 1200, maxPower: 35, passes: 1 },
    items: [
      { role: 'cut', label: 'Contorno + Furos', svg: svgCut, x: 30, y: 30, w, h },
      { role: 'engrave_line', label: 'Moldura Interna', svg: svgBorder, x: 36, y: 36, w: w - 12, h: h - 12 },
      { role: 'engrave_fill', label: 'Texto', text: labelText, x: 55, y: 30 + h * 0.35, w: w - 50, h: h * 0.30 }
    ]
  };
}

// ==================== MODO ONLINE (GEMINI / OPENAI / GROQ / OLLAMA) ====================

const SYSTEM_PROMPT = `Você é o AI Designer integrado ao CorteFree (software de corte e gravação a laser em MDF).
Responda APENAS com um JSON válido (sem markdown, sem \`\`\`json), neste formato exato:
{
  "reply": "Explicação curta em português do projeto criado",
  "material": "MDF 3mm",
  "cutPreset": { "speed": 240, "maxPower": 90, "passes": 2, "kerf": 0.1 },
  "engraveFillPreset": { "speed": 2500, "maxPower": 45, "passes": 1, "interval": 0.12 },
  "engraveLinePreset": { "speed": 1200, "maxPower": 35, "passes": 1 },
  "items": [
    {
      "role": "cut" | "engrave_fill" | "engrave_line",
      "label": "Nome da parte",
      "svg": "<svg xmlns=\\"http://www.w3.org/2000/svg\\" viewBox=\\"0 0 200 150\\">...</svg>",
      "x": 30, "y": 30, "w": 200, "h": 150
    }
  ]
}
Regras para o SVG:
- Use apenas <path>, <rect>, <circle>, <ellipse>, <line>, <polygon>, <polyline>. Não use <text> dentro do SVG (se precisar de texto, use item com campo "text": "..." em vez de "svg").
- Dimensões em milímetros compatíveis com mesa 400x400mm.`;

async function generateOnlineDesign(promptText, config) {
  let rawText = '';

  if (config.provider === 'gemini') {
    const model = config.model || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: `${SYSTEM_PROMPT}\n\nPedido do usuário: ${promptText}` }] }],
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
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: promptText }
        ]
      })
    });
    if (!res.ok) throw new Error(`Erro API (${res.status}): ${await res.text()}`);
    const data = await res.json();
    rawText = data.choices?.[0]?.message?.content || '';
  }

  const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed || !Array.isArray(parsed.items)) {
    throw new Error('A IA retornou um formato inválido.');
  }
  return parsed;
}
