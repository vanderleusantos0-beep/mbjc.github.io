import { useSyncExternalStore } from 'react';
import type { BleErrorCode, DeviceReadings, LinkInfo } from '../types';
import { allOptionalServices, pickAdapters } from './adapters';
import { BRIDGE_SILENCE_MS, isBridgeUrl, parseBridgeMessage } from './bridge';
import { discoverServices, parseServiceUuids, readDeviceInfo } from './discovery';

export interface BleSnapshot {
  link: LinkInfo;
  readings: DeviceReadings;
}

const INITIAL_LINK: LinkInfo = {
  state: 'disconnected',
  deviceName: null,
  model: null,
  manufacturer: null,
  firmware: null,
  adapters: [],
  services: [],
  protocolSupported: false,
  rssi: null,
  error: null,
  errorDetail: null,
  attempt: 0,
};

const RETRY_DELAYS = [2000, 4000, 8000];

export function bleSupport(): { ok: boolean; webBluetooth: boolean; secure: boolean } {
  const webBluetooth = typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  const secure = typeof window !== 'undefined' && window.isSecureContext;
  return { ok: webBluetooth && secure, webBluetooth, secure };
}

/**
 * Bluetooth-Manager: Verbindung, Geräteerkennung, GATT-Service-Erkennung.
 * Datenübertragung und -interpretation liegen in den Protokoll-Adaptern,
 * die Anzeige im Dashboard (React). Der Manager sendet selbst nichts an den Roller.
 */
class BluetoothManager {
  private snap: BleSnapshot = { link: INITIAL_LINK, readings: {} };
  private listeners = new Set<() => void>();
  private device: BluetoothDevice | null = null;
  private stops: Array<() => void> = [];
  private manualDisconnect = false;
  private retryTimer: number | undefined;
  private wheelMm = 0;
  private known: BluetoothServiceUUID[] = allOptionalServices();
  private ws: WebSocket | null = null;
  private bridgeUrl: string | null = null;
  private watchdog: number | undefined;

  /** Radumfang aus den Einstellungen (für berechnete Geschwindigkeit aus Raddrehzahl). */
  setWheelCircumference = (mm: number) => {
    this.wheelMm = Number.isFinite(mm) && mm > 0 ? mm : 0;
  };

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  getSnapshot = () => this.snap;

  private emit() {
    this.listeners.forEach((l) => l());
  }
  private setLink(p: Partial<LinkInfo>, readings?: DeviceReadings) {
    this.snap = { link: { ...this.snap.link, ...p }, readings: readings ?? this.snap.readings };
    this.emit();
  }
  private merge(r: DeviceReadings) {
    this.snap = { ...this.snap, readings: { ...this.snap.readings, ...r } };
    this.emit();
  }

  /**
   * `extraUuids`: optionale, kommagetrennte Service-UUIDs aus offizieller Hersteller-Dokumentation.
   * Alles bis zum requestDevice()-Aufruf läuft synchron, damit die Nutzer-Geste gültig bleibt.
   */
  async connect(extraUuids = ''): Promise<void> {
    const sup = bleSupport();
    if (!sup.webBluetooth) return this.setLink({ state: 'error', error: 'unsupported' });
    if (!sup.secure) return this.setLink({ state: 'error', error: 'insecure' });
    const extra = parseServiceUuids(extraUuids);
    if (extra.invalid.length) return this.setLink({ state: 'error', error: 'badUuid', errorDetail: extra.invalid.join(', ') });

    window.clearTimeout(this.retryTimer);
    this.closeBridge();
    this.setLink({ state: 'connecting', error: null, errorDetail: null, attempt: 0 });
    try {
      // Systemdialog des Browsers: Nutzer wählt den Roller aus.
      this.known = allOptionalServices(extra.valid);
      const device = await navigator.bluetooth.requestDevice({
        acceptAllDevices: true,
        optionalServices: this.known,
      });
      this.releaseDevice();
      this.device = device;
      this.manualDisconnect = false;
      device.addEventListener('gattserverdisconnected', this.onDisconnected);
      await this.attach(device);
    } catch (e) {
      this.fail(e);
    }
  }

  /** Vorheriges Gerät sauber lösen, wenn ein anderes gewählt wurde. */
  private releaseDevice() {
    const d = this.device;
    if (!d) return;
    d.removeEventListener('gattserverdisconnected', this.onDisconnected);
    this.runStop();
    if (d.gatt?.connected) d.gatt.disconnect();
    this.device = null;
  }

  /** Verbindung über eine Bluetooth-Bridge (WebSocket) – für Geräte ohne Web Bluetooth, z. B. iPhone. */
  connectBridge(url: string): void {
    const u = url.trim();
    if (!isBridgeUrl(u)) return this.setLink({ state: 'error', error: 'badBridgeUrl', errorDetail: u });
    window.clearTimeout(this.retryTimer);
    this.releaseDevice(); // nie zwei Verbindungen gleichzeitig
    this.closeBridge();
    this.manualDisconnect = false;
    this.bridgeUrl = u;
    this.setLink({ state: 'connecting', error: null, errorDetail: null, attempt: 0 }, {});
    this.openBridge(u, 0);
  }

  private openBridge(url: string, attempt: number) {
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      this.setLink({ state: 'error', error: 'bridge', errorDetail: null });
      return;
    }
    this.ws = ws;
    let wasOpen = false;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      wasOpen = true;
      this.setLink({
        state: 'connected', deviceName: 'Bridge', model: null, manufacturer: null, firmware: null, services: [],
        adapters: [{ id: 'bridge-ws', label: 'Bluetooth-Bridge (WebSocket)' }], protocolSupported: true,
        error: null, errorDetail: null, attempt: 0, rssi: null,
      });
      this.armWatchdog(ws);
    };
    ws.onmessage = (ev: MessageEvent) => {
      if (this.ws !== ws || typeof ev.data !== 'string') return;
      const m = parseBridgeMessage(ev.data);
      if (!m) return; // fehlerhafte Pakete ignorieren
      this.armWatchdog(ws);
      if (m.kind === 'reset') return this.setLink({}, {});
      if (m.model) this.setLink({ model: m.model });
      this.merge(m.readings);
    };
    ws.onerror = () => undefined; // onclose folgt
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      window.clearTimeout(this.watchdog);
      if (this.manualDisconnect) return;
      if (wasOpen) {
        this.snap = { ...this.snap, readings: {} }; // alte Werte nie als live stehen lassen
        this.bridgeRetry(1);
      } else if (attempt > 0) this.bridgeRetry(attempt + 1);
      else this.setLink({ state: 'error', error: 'bridge', errorDetail: null });
    };
  }

  private bridgeRetry(attempt: number) {
    const url = this.bridgeUrl;
    if (!url || attempt > RETRY_DELAYS.length) {
      this.setLink({ state: 'lost', attempt: 0 });
      return;
    }
    this.setLink({ state: 'lost', attempt });
    this.retryTimer = window.setTimeout(() => {
      if (!this.manualDisconnect && this.bridgeUrl === url && !this.ws) this.openBridge(url, attempt);
    }, RETRY_DELAYS[attempt - 1]);
  }

  /** Keine Nachricht mehr → Verbindung gilt als verloren (löst Wiederverbindung aus). */
  private armWatchdog(ws: WebSocket) {
    window.clearTimeout(this.watchdog);
    this.watchdog = window.setTimeout(() => {
      if (this.ws === ws) ws.close();
    }, BRIDGE_SILENCE_MS);
  }

  private closeBridge() {
    const w = this.ws;
    this.ws = null;
    this.bridgeUrl = null;
    window.clearTimeout(this.watchdog);
    if (w) w.close();
  }

  async reconnect(): Promise<void> {
    window.clearTimeout(this.retryTimer);
    if (this.bridgeUrl) return this.connectBridge(this.bridgeUrl);
    if (!this.device) return this.connect();
    this.manualDisconnect = false;
    this.setLink({ state: 'connecting', error: null, errorDetail: null, attempt: 0 });
    try {
      await this.attach(this.device);
    } catch (e) {
      this.fail(e);
    }
  }

  disconnect(): void {
    this.manualDisconnect = true;
    window.clearTimeout(this.retryTimer);
    this.closeBridge();
    this.runStop();
    if (this.device?.gatt?.connected) this.device.gatt.disconnect();
    this.setLink({ ...INITIAL_LINK }, {});
  }

  private async attach(device: BluetoothDevice): Promise<void> {
    if (!device.gatt) throw new DOMException('no gatt', 'NetworkError');
    const server = await device.gatt.connect();

    // GATT-Service-Erkennung (nur Services, die per optionalServices freigegeben wurden)
    const services = await discoverServices(server, this.known);
    const candidates = pickAdapters(services.map((s) => s.uuid));
    const info = await readDeviceInfo(server);
    const model = [info.manufacturer, info.model].filter(Boolean).join(' ') || device.name || null;

    this.setLink({
      state: 'connected',
      deviceName: device.name ?? null,
      model,
      manufacturer: info.manufacturer,
      firmware: info.firmware,
      services,
      adapters: candidates.map((a) => ({ id: a.id, label: a.label })),
      protocolSupported: candidates.length > 0,
      error: candidates.length ? null : 'noProtocol',
      errorDetail: null,
      attempt: 0,
      rssi: null,
    });
    this.watchRssi(device);

    // Datenübertragung: jeder Adapter einzeln; ein fehlschlagender Adapter stoppt die anderen nicht.
    this.runStop();
    const started: typeof candidates = [];
    for (const a of candidates) {
      try {
        this.stops.push(
          await a.start({ server, emit: (r) => this.merge(r), getWheelCircumferenceMm: () => this.wheelMm }),
        );
        started.push(a);
      } catch {
        /* Dienst/Characteristic nicht lesbar → Adapter nicht aktiv */
      }
    }
    this.setLink({
      adapters: started.map((a) => ({ id: a.id, label: a.label })),
      protocolSupported: started.length > 0,
      error: started.length ? null : 'noProtocol',
    });
  }

  private onDisconnected = () => {
    this.runStop();
    // Alte Werte nie als "live" stehen lassen.
    this.snap = { ...this.snap, readings: {} };
    if (this.manualDisconnect) {
      this.setLink({ ...INITIAL_LINK });
      return;
    }
    this.setLink({ state: 'lost', attempt: 0 });
    this.scheduleRetry(1);
  };

  private scheduleRetry(attempt: number) {
    if (attempt > RETRY_DELAYS.length || !this.device) {
      this.setLink({ state: 'lost', attempt: 0 });
      return;
    }
    this.setLink({ state: 'lost', attempt });
    this.retryTimer = window.setTimeout(async () => {
      if (this.manualDisconnect || !this.device) return;
      try {
        await this.attach(this.device);
      } catch {
        this.scheduleRetry(attempt + 1);
      }
    }, RETRY_DELAYS[attempt - 1]);
  }

  private runStop() {
    for (const stop of this.stops) {
      try {
        stop();
      } catch {
        /* Gerät evtl. schon getrennt */
      }
    }
    this.stops = [];
  }

  private watchRssi(device: BluetoothDevice) {
    // Experimentell (Chrome-Flag): nicht überall verfügbar → dann bleibt RSSI "n/v".
    const d = device as unknown as {
      watchAdvertisements?: () => Promise<void>;
      addEventListener: (t: string, f: (e: { rssi?: number }) => void) => void;
    };
    if (typeof d.watchAdvertisements !== 'function') return;
    d.addEventListener('advertisementreceived', (e) => {
      if (typeof e.rssi === 'number') this.setLink({ rssi: e.rssi });
    });
    d.watchAdvertisements().catch(() => undefined);
  }

  private fail(e: unknown) {
    const name = (e as { name?: string })?.name;
    let code: BleErrorCode = 'unknown';
    if (name === 'NotFoundError') code = 'cancelled';
    else if (name === 'SecurityError' || name === 'NotAllowedError') code = 'denied';
    else if (name === 'NetworkError' || name === 'InvalidStateError') code = 'gatt';
    else if (name === 'NotSupportedError') code = 'unsupported';
    if (code === 'cancelled') {
      this.setLink({ state: this.snap.link.state === 'connected' ? 'connected' : 'disconnected', error: code, errorDetail: null });
    } else {
      this.setLink({ state: 'error', error: code, errorDetail: null });
    }
  }
}

export const bluetoothManager = new BluetoothManager();

export function useBluetooth(): BleSnapshot {
  return useSyncExternalStore(bluetoothManager.subscribe, bluetoothManager.getSnapshot);
}
