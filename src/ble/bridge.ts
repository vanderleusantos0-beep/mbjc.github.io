import type { DeviceReadings, DriveMode } from '../types';

/**
 * Bluetooth-Bridge (z. B. für iOS/Safari): Ein lokaler Dienst oder eine native App spricht mit dem Roller
 * und schickt die gelesenen Werte als JSON per WebSocket an das Dashboard. Das Dashboard kennt dabei
 * weder Hersteller-UUIDs noch Verschlüsselung – es übernimmt nur geprüfte Werte.
 *
 * Nachrichten (je eine JSON-Zeile pro WebSocket-Frame, mindestens alle 5 s, sonst gilt die Verbindung als verloren):
 *   {"type":"readings","readings":{"batteryPct":80,"speedKmh":12.3,"odometerKm":1234.5},"model":"…"}
 *   {"type":"reset"}      → alle bisherigen Werte verwerfen (z. B. Roller nicht mehr erreichbar)
 * Fehlende Felder bedeuten „nicht übertragen“ und werden als N/V angezeigt.
 */
export interface BridgeMessage {
  kind: 'readings' | 'reset';
  readings: DeviceReadings;
  model?: string;
}

export const BRIDGE_SILENCE_MS = 10000;

export function isBridgeUrl(u: string): boolean {
  try {
    const p = new URL(u);
    return (p.protocol === 'ws:' || p.protocol === 'wss:') && p.host.length > 0;
  } catch {
    return false;
  }
}

const num = (v: unknown, min: number, max: number): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : undefined;

const MODES: DriveMode[] = ['ECO', 'NORMAL', 'SPORT'];

export function parseBridgeMessage(raw: string): BridgeMessage | null {
  if (raw.length > 20000) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;
  const m = data as { type?: unknown; readings?: unknown; model?: unknown };
  if (m.type === 'reset') return { kind: 'reset', readings: {} };
  if (m.type !== 'readings' || typeof m.readings !== 'object' || m.readings === null) return null;

  const r = m.readings as Record<string, unknown>;
  const out: DeviceReadings = {};
  const batteryPct = num(r.batteryPct, 0, 100);
  const speedKmh = num(r.speedKmh, 0, 100);
  const rangeKm = num(r.rangeKm, 0, 500);
  const odometerKm = num(r.odometerKm, 0, 500000);
  const temperatureC = num(r.temperatureC, -40, 150);
  if (batteryPct !== undefined) out.batteryPct = batteryPct;
  if (speedKmh !== undefined) out.speedKmh = speedKmh;
  if (rangeKm !== undefined) out.rangeKm = rangeKm;
  if (odometerKm !== undefined) out.odometerKm = odometerKm;
  if (temperatureC !== undefined) out.temperatureC = temperatureC;
  if (typeof r.mode === 'string' && (MODES as string[]).includes(r.mode)) out.mode = r.mode as DriveMode;
  if (Array.isArray(r.errors)) {
    // Codes werden unverändert als Text übernommen; Klartext gibt es nur, wenn ein Adapter ihn verifiziert kennt.
    out.errors = r.errors.filter((e): e is string | number => typeof e === 'string' || typeof e === 'number').slice(0, 20).map((e) => String(e).slice(0, 64));
  }
  const model = typeof m.model === 'string' ? m.model.trim().slice(0, 80) : '';
  return { kind: 'readings', readings: out, model: model || undefined };
}
