# Scooter OS – Digitalcockpit

React + TypeScript + Tailwind + Leaflet. Zwei getrennte Modi: **DEMO** (simuliert) und **ECHT** (Web Bluetooth).

```bash
npm install
npm run dev      # localhost zählt als sicherer Kontext
npm run build
```
Web Bluetooth und Geolocation brauchen HTTPS (oder localhost). Empfohlen: Chrome/Edge (Desktop, Android). iOS/Safari: nicht unterstützt → native App oder Bluetooth-Bridge nötig.

## Architektur
```
src/ble/BluetoothManager.ts   Verbindung, Geräteauswahl, Abbruch-Erkennung, Auto-Reconnect (3 Versuche), Adapter-Steuerung
src/ble/discovery.ts          Geräte-/GATT-Service-Erkennung (rein lesend), Device Information, UUID-Eingabe
src/ble/adapters/types.ts     Schnittstelle ScooterAdapter (austauschbar, Datenübertragung + Interpretation)
src/ble/adapters/index.ts     Registrierung; passende Adapter werden anhand der gefundenen Services gewählt
src/ble/adapters/genericBattery.ts   Standard-BLE Battery Service 0x180F (Akkustand)
src/ble/adapters/cyclingSpeed.ts     Standard-BLE Cycling Speed & Cadence 0x1816 (Geschwindigkeit, BERECHNET)
src/vehicle/vehicle.ts        Datenquellen-Mischung + Herkunftskennzeichnung, Demo-Simulation
src/gps  src/nav  src/voice  src/assistant   GPS, Routing/Ansagen, TTS/STT, Assistent
src/components                Anzeige
```
Jeder Wert trägt eine Herkunft: `ROLLER` (vom Gerät gelesen), `BERECHNET`, `SIMULIERT`, `GPS`, `N/V`.
Im ECHT-Modus erscheinen nie simulierte Werte; fehlende Werte zeigen `--` / `N/V`.

## Wichtig: Hersteller-Protokoll
Es sind **bewusst keine** erfundenen Hersteller-UUIDs oder Datenformate enthalten. Ohne Hersteller-Adapter liest die App nur, was der Bluetooth-SIG-Standard definiert, und nur, wenn der Roller diese Dienste anbietet:

| Standardprofil | UUID | Ergebnis im Dashboard |
|---|---|---|
| Battery Service | 0x180F / 0x2A19 | Akkustand, Herkunft `ROLLER` |
| Device Information | 0x180A | Hersteller, Modell, Firmware |
| Cycling Speed & Cadence | 0x1816 / 0x2A5B | Geschwindigkeit aus Radumdrehungen × Radumfang (Einstellungen), Herkunft `BERECHNET` |

Fahrmodus, Kilometerstand, Temperatur und Fehlercodes erscheinen erst, wenn ein Adapter für ein **dokumentiertes** Protokoll existiert; bis dahin stehen sie als `N/V` da (auch „keine Fehler“ wird nie behauptet). Viele Roller (z. B. mit App-Pairing/Authentifizierung) bieten diese Standarddienste nicht an – dann verbindet die App, zeigt unter „Erkannte GATT-Dienste“, was freigegeben ist, und liefert keine Fahrzeugdaten. Web Bluetooth listet nur Dienste auf, die beim Verbinden angefragt wurden; weitere UUIDs aus der **offiziellen** Herstellerdokumentation lassen sich unter „Erweitert“ eintragen.

Mehrere passende Standard-Adapter laufen gleichzeitig. Ein Hersteller-Adapter mit `exclusive: true` verdrängt sie.

### Neuen Scooter-Adapter hinzufügen
1. `src/ble/adapters/<hersteller>.ts` anlegen und `ScooterAdapter` implementieren (`serviceUuids`, `supports`, `start`, `exclusive: true`).
2. In `start()` nur **lesen/abonnieren** und mit `emit({ speedKmh, batteryPct, … })` nur tatsächlich gelesene Werte melden.
3. In `src/ble/adapters/index.ts` in `ADAPTERS` eintragen. Werte, die aus Rohdaten abgeleitet werden, mit `speedSource: 'calculated'` melden (bzw. im Adapter entsprechend kennzeichnen).

## Sicherheit
- Es werden keine Schreibbefehle an den Roller gesendet; der Fahrmodus wird nur angezeigt.
- Ab > 3 km/h sind Einstellungen, Zieleingabe, Tastatureingabe und Verbinden gesperrt; Sprachsteuerung und Ansagen bleiben aktiv.

## Externe Dienste (benötigen Internet)
Kartenkacheln (OpenStreetMap), Routing (routing.openstreetmap.de, Fahrradprofil), Suche (Nominatim), Ladestationen (Overpass). Für Produktivbetrieb eigene Instanzen oder Anbieter mit passender Nutzungsvereinbarung verwenden.

## iOS / Safari und Bluetooth-Bridge
Safari und alle iOS-Browser außer speziellen Web-Bluetooth-Browsern (z. B. Bluefy) unterstützen Web Bluetooth nicht. Als Alternative nimmt das Dashboard Werte von einer **Bluetooth-Bridge** per WebSocket entgegen (`src/ble/bridge.ts`, Eingabe unter *Erweitert* im Verbindungs-Panel). Die Bridge – ein lokaler Dienst oder eine native App – spricht mit dem Roller; das Dashboard kennt weder Hersteller-UUIDs noch Verschlüsselung.

Nachrichten (JSON, mindestens alle 5 s; nach 10 s Stille gilt die Verbindung als verloren und wird 3× neu versucht):
```json
{"type":"readings","readings":{"batteryPct":80,"speedKmh":12.3,"odometerKm":1234.5,"mode":"ECO","errors":["<Code unverändert>"]},"model":"…"}
{"type":"reset"}
```
Gültig sind `batteryPct` 0–100, `speedKmh` 0–100, `rangeKm`, `odometerKm`, `temperatureC`, `mode` (ECO/NORMAL/SPORT) und `errors` (Codes werden unverändert angezeigt). Ungültige Werte und Pakete werden verworfen, fehlende Felder erscheinen als `N/V`. Werte der Bridge werden als `ROLLER` gekennzeichnet – die Bridge steht dafür ein. Auf HTTPS-Seiten (GitHub Pages) verlangt der Browser `wss://`; unter Safari gilt das auch für lokale Adressen.

## Getestet / nicht getestet
Geprüft: Syntax aller Quelldateien, Vollständigkeit der DE/EN-Texte, CSC-Parser (inkl. Überlauf) und UUID-Parser per Testskript. **Nicht** geprüft: `npm run build` und der Betrieb mit einem echten Roller – beides war in der Entwicklungsumgebung nicht möglich (kein Paketzugriff, keine Bluetooth-Hardware).

## Veröffentlichen mit GitHub Pages
1. Neues Repository auf github.com anlegen, den Projektinhalt hochladen (Branch `main`).
2. Repository → Settings → Pages → Source: **GitHub Actions**.
3. Jeder Push auf `main` baut (`.github/workflows/deploy.yml`) und veröffentlicht unter `https://<name>.github.io/<repo>/` (HTTPS, wie Web Bluetooth es braucht).
