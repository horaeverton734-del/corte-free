import { state } from './state.js';

// Driver WebSerial para GRBL 1.1

class GrblController {
  constructor() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.queue = [];
    this.waitingAck = false;
    this.statusTimer = null;
    this.onLog = () => {};
    this.onStatusChange = () => {};
    this.readBuffer = '';
  }

  async connect(baudRate = 115200) {
    if (!('serial' in navigator)) {
      throw new Error('WebSerial API não suportada neste navegador. Use Chrome ou Edge.');
    }
    this.port = await navigator.serial.requestPort();
    await this.port.open({ baudRate });

    this.writer = this.port.writable.getWriter();
    state.grbl.connected = true;
    state.grbl.state = 'Conectado';
    this.onStatusChange();
    this.onLog('Conectado à placa GRBL.');

    this.startReading();
    this.statusTimer = setInterval(() => {
      if (state.grbl.connected) this.sendRealtime('?');
    }, 350);
  }

  async disconnect() {
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
    try { if (this.reader) await this.reader.cancel(); } catch {}
    try { if (this.writer) this.writer.releaseLock(); } catch {}
    try { if (this.port) await this.port.close(); } catch {}
    this.port = null;
    this.queue = [];
    this.waitingAck = false;
    state.grbl.connected = false;
    state.grbl.running = false;
    state.grbl.paused = false;
    state.grbl.state = 'Desconectado';
    this.onStatusChange();
    this.onLog('Desconectado.');
  }

  async startReading() {
    const decoder = new TextDecoderStream();
    this.port.readable.pipeTo(decoder.writable).catch(() => {});
    this.reader = decoder.readable.getReader();

    try {
      while (true) {
        const { value, done } = await this.reader.read();
        if (done) break;
        if (value) this.handleIncoming(value);
      }
    } catch (err) {
      this.onLog(`Erro leitura serial: ${err.message}`);
    }
  }

  handleIncoming(chunk) {
    this.readBuffer += chunk;
    const lines = this.readBuffer.split(/\r?\n/);
    this.readBuffer = lines.pop();

    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;

      if (line.startsWith('<') && line.endsWith('>')) {
        this.parseStatusReport(line);
        continue;
      }

      if (line === 'ok' || line.startsWith('error:')) {
        if (line.startsWith('error:')) this.onLog(`GRBL ${line}`);
        this.waitingAck = false;
        this.processQueue();
      } else {
        this.onLog(line);
      }
    }
  }

  parseStatusReport(report) {
    const inner = report.slice(1, -1);
    const parts = inner.split('|');
    state.grbl.state = parts[0] || 'Idle';
    for (const p of parts) {
      if (p.startsWith('MPos:') || p.startsWith('WPos:')) {
        const coords = p.slice(5).split(',').map(Number);
        if (coords.length >= 2) {
          state.grbl.mpos = { x: coords[0], y: coords[1], z: coords[2] || 0 };
        }
      }
    }
    this.onStatusChange();
  }

  async sendRealtime(char) {
    if (!this.writer) return;
    const data = new TextEncoder().encode(char);
    await this.writer.write(data);
  }

  sendCommand(cmd) {
    if (!state.grbl.connected) return;
    this.queue.push(cmd.trim());
    this.processQueue();
  }

  sendGCodeLines(gcodeText) {
    if (!state.grbl.connected) {
      throw new Error('Conecte a máquina antes de iniciar.');
    }
    const lines = gcodeText
      .split(/\r?\n/)
      .map(l => l.split(';')[0].trim())
      .filter(Boolean);

    state.grbl.running = true;
    state.grbl.paused = false;
    this.queue.push(...lines);
    this.onLog(`Enviando ${lines.length} linhas de G-Code...`);
    this.processQueue();
  }

  async processQueue() {
    if (this.waitingAck || !this.writer) return;
    if (this.queue.length === 0) {
      if (state.grbl.running) {
        state.grbl.running = false;
        this.onLog('Trabalho finalizado!');
        this.onStatusChange();
      }
      return;
    }

    const next = this.queue.shift();
    this.waitingAck = true;
    await this.writer.write(new TextEncoder().encode(next + '\n'));
  }

  pause() {
    state.grbl.paused = true;
    this.sendRealtime('!');
    this.onStatusChange();
  }

  resume() {
    state.grbl.paused = false;
    this.sendRealtime('~');
    this.onStatusChange();
  }

  stop() {
    this.queue = [];
    this.waitingAck = false;
    state.grbl.running = false;
    state.grbl.paused = false;
    this.sendRealtime('\x18'); // Soft-reset GRBL
    this.onLog('Parada de emergência (Ctrl-X) enviada.');
    this.onStatusChange();
  }

  jog(dx, dy, feed = 2000) {
    this.sendCommand(`$J=G91 G21 X${dx} Y${dy} F${feed}`);
  }
}

export const grbl = new GrblController();
