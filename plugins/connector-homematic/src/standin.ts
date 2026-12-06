import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { decodeCall, encodeFault, encodeResponse, type RpcValue } from './xmlrpc.ts';

/**
 * Ein Platzhalter für eine Homematic-Zentrale, nur für Tests und die Testinstanz: Er beantwortet die Aufrufe,
 * die der Konnektor benutzt – Geräteliste, Beschreibungen, Werte, Setzen. Drei erfundene Geräte: ein Schalter, ein Rollladen, ein Wandthermostat.
 * Unter derselben Adresse spielt er auch die Logikschicht: Namen, Stand aller Werte mit Zeitstempeln, dazu ein
 * Gerät von CUxD, vier Systemvariablen und ein Programm, die nur sie kennt. Ihre Skripte führt er nicht aus – er
 * erkennt sie an ihren Merkmalen.
 */
export interface StandIn {
  host: string;
  port: number;
  /** Ändert einen Wert, als hätte jemand am Gerät gedrückt. */
  set(address: string, key: string, value: RpcValue): void;
  /** Wie oft sich jemand für Meldungen angemeldet hat – der Konnektor darf das nie tun. */
  registrations(): number;
  /** Zählt die Aufrufe je Art. */
  calls: Map<string, number>;
  /** Stellt sich tot, wie eine Zentrale ohne Strom. */
  setDown(down: boolean): void;
  /** Lässt nur die Logikschicht ausfallen; die Geräteschnittstelle antwortet weiter. */
  setRegaDown(down: boolean): void;
  /** Die Aufrufe zum Setzen, in der Reihenfolge des Eintreffens. */
  written: { address: string; key: string; value: RpcValue }[];
  /** Verlangt ab jetzt Benutzer und Kennwort. */
  requireLogin(username: string, password: string): void;
  /** Ändert, was nur die Logikschicht kennt – "sysvar.1001" oder "CUxD.CUX2801001:1.STATE". */
  setRega(name: string, value: RegaValue): void;
  /** Was über die Logikschicht gesetzt oder ausgeführt wurde: Objekt und Ausdruck, wie sie im Skript standen. */
  regaWritten: { object: string; value: string }[];
  /** Wie viele Werte die letzte Abfrage aller Werte nannte. */
  lastValueCount(): number;
  /** Stellt die Uhr der Zentrale vor. */
  advance(seconds: number): void;
  /** Spielt eine Logikschicht, die keine Zeitstempel kennt und solche Skripte abbricht. */
  setNoTimestamps(none: boolean): void;
  close(): Promise<void>;
}

type RegaValue = boolean | number | string;
/** Was nur die Logikschicht kennt; `name` ist bei Systemvariablen ihr Name, bei Gerätewerten der Name des Werts. */
const REGA: { name: string; id?: number; valueType: number; subType: number; operations?: number; unit?: string; list?: string; value: RegaValue }[] = [
  { name: 'CUxD.CUX2801001:1.STATE', valueType: 2, subType: 2, operations: 7, value: false },
  { name: 'CUxD.CUX2801001:1.PRESS_SHORT', valueType: 2, subType: 2, operations: 2, value: false },
  { name: 'Post im Briefkasten', id: 1001, valueType: 2, subType: 2, value: false },
  { name: 'Mülltonne', id: 1002, valueType: 16, subType: 29, list: 'keine;Gelber Sack;Biotonne', value: 0 },
  { name: 'Hinweis', id: 1003, valueType: 20, subType: 11, value: 'Hintertür offen' },
  { name: 'Regenmenge heute', id: 1004, valueType: 4, subType: 0, unit: 'mm', value: 1.5 },
];
const PROGRAMS = [{ id: 2001, name: 'Rollläden runter' }];

const param = (type: string, operations: number, extra: Record<string, RpcValue> = {}): RpcValue => ({ TYPE: type, OPERATIONS: operations, UNIT: '', ...extra });
const MAINTENANCE: Record<string, RpcValue> = { UNREACH: param('BOOL', 5), LOWBAT: param('BOOL', 5), RSSI_DEVICE: param('INTEGER', 5, { UNIT: 'dBm' }) };

/** Die Geräteliste: je Gerät ein Eintrag ohne Kanalnummer und seine Kanäle. */
const DEVICES: { address: string; type: string; parent: string; version: number; name: string; description: Record<string, RpcValue>; values: Record<string, RpcValue> }[] = [
  { address: 'NEQ0000001:0', type: 'MAINTENANCE', parent: 'HM-LC-Sw1-DR', version: 8, name: 'Flurlicht:0', description: MAINTENANCE, values: { UNREACH: false, LOWBAT: false, RSSI_DEVICE: -61 } },
  {
    address: 'NEQ0000001:1',
    type: 'SWITCH',
    parent: 'HM-LC-Sw1-DR',
    version: 8,
    name: 'Flurlicht',
    description: { STATE: param('BOOL', 7), WORKING: param('BOOL', 5), INHIBIT: param('BOOL', 7), INSTALL_TEST: param('ACTION', 2), ON_TIME: param('FLOAT', 2, { UNIT: 's' }) },
    values: { STATE: false, WORKING: false, INHIBIT: false },
  },
  { address: '00111A0000BBBB:0', type: 'MAINTENANCE', parent: 'HmIP-BROLL', version: 3, name: 'Rollladen Küche:0', description: MAINTENANCE, values: { UNREACH: false, LOWBAT: false, RSSI_DEVICE: -70 } },
  {
    address: '00111A0000BBBB:4',
    type: 'SHUTTER_VIRTUAL_RECEIVER',
    parent: 'HmIP-BROLL',
    version: 3,
    name: 'Rollladen Küche',
    description: { LEVEL: param('FLOAT', 7, { UNIT: '100%' }), STOP: param('ACTION', 2), ACTIVITY_STATE: param('ENUM', 5, { VALUE_LIST: ['UNKNOWN', 'UP', 'DOWN', 'STABLE'] }) },
    values: { LEVEL: 0.5, ACTIVITY_STATE: 3 },
  },
  { address: '00222B0000CCCC:0', type: 'MAINTENANCE', parent: 'HmIP-WTH-2', version: 2, name: 'Thermostat Bad:0', description: MAINTENANCE, values: { UNREACH: false, LOWBAT: false, RSSI_DEVICE: -55 } },
  {
    address: '00222B0000CCCC:1',
    type: 'HEATING_CLIMATECONTROL_TRANSCEIVER',
    parent: 'HmIP-WTH-2',
    version: 2,
    name: 'Thermostat Bad',
    description: { ACTUAL_TEMPERATURE: param('FLOAT', 5, { UNIT: '°C' }), HUMIDITY: param('INTEGER', 5, { UNIT: '%' }), SET_POINT_TEMPERATURE: param('FLOAT', 7, { UNIT: '°C' }) },
    values: { ACTUAL_TEMPERATURE: 22.4, HUMIDITY: 58, SET_POINT_TEMPERATURE: 21 },
  },
];

export async function startStandIn(port = 0): Promise<StandIn> {
  const values = new Map(DEVICES.map((entry) => [entry.address, { ...entry.values }]));
  const calls = new Map<string, number>();
  let down = false;
  let regaDown = false;
  const written: StandIn['written'] = [];
  let registrations = 0;
  let login: string | undefined;
  let offset = 0;
  const clock = () => Math.floor(Date.now() / 1000) + offset;
  /** Wann jeder Wert zuletzt gemeldet wurde, nach der Uhr der Zentrale. */
  const stamps = new Map<string, number>();
  const stamp = (name: string) => void stamps.set(name, clock());
  const rega = new Map(REGA.map((entry) => [entry.id ? `sysvar.${entry.id}` : entry.name, { ...entry }]));
  const regaWritten: StandIn['regaWritten'] = [];
  let lastValueCount = 0;
  let noTimestamps = false;

  const answer = (method: string, params: RpcValue[]): RpcValue => {
    const channel = DEVICES.find((entry) => entry.address === params[0]);
    switch (method) {
      case 'listDevices': {
        const parents = [...new Set(DEVICES.map((entry) => entry.address.split(':')[0]!))];
        return [
          ...parents.map((address) => ({ ADDRESS: address, TYPE: DEVICES.find((entry) => entry.address.startsWith(address))!.parent, PARAMSETS: ['MASTER'], CHILDREN: DEVICES.filter((entry) => entry.address.startsWith(address)).map((entry) => entry.address) })),
          ...DEVICES.map((entry) => ({ ADDRESS: entry.address, TYPE: entry.type, PARENT: entry.address.split(':')[0]!, PARENT_TYPE: entry.parent, VERSION: entry.version, PARAMSETS: ['MASTER', 'VALUES'] })),
        ];
      }
      case 'getParamsetDescription':
        if (!channel) throw new Fault(-2, 'Unknown instance');
        return channel.description;
      case 'getParamset':
        if (!channel) throw new Fault(-2, 'Unknown instance');
        return values.get(channel.address)!;
      case 'getValue':
        if (!channel) throw new Fault(-2, 'Unknown instance');
        return values.get(channel.address)![String(params[1])] ?? '';
      case 'setValue': {
        const key = String(params[1]);
        const described = channel?.description[key] as { TYPE?: string; OPERATIONS?: number } | undefined;
        if (!channel || !described) throw new Fault(-5, 'Unknown parameter');
        if (!((described.OPERATIONS ?? 0) & 2)) throw new Fault(-6, 'Operation not supported');
        written.push({ address: channel.address, key, value: params[2]! });
        if (described.TYPE !== 'ACTION' && key !== 'ON_TIME') {
          values.get(channel.address)![key] = params[2]!;
          stamp(`${channel.address}.${key}`);
        }
        return '';
      }
      case 'init':
        if (params[1]) registrations++;
        return '';
      default:
        throw new Fault(-1, `Unknown method ${method}`);
    }
  };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      // Die Zentrale schreibt in ISO-8859-1 und sagt das in der ersten Zeile
      const send = (body: string, type = 'text/xml') => {
        const bytes = Buffer.from(body.replace('<?xml version="1.0"?>', '<?xml version="1.0" encoding="iso-8859-1"?>'), 'latin1');
        response.writeHead(200, { 'Content-Type': type, 'Content-Length': bytes.length });
        response.end(bytes);
      };
      if (down) return void request.socket.destroy();
      if (login && request.headers.authorization !== login) return void response.writeHead(401).end();
      if (request.url?.startsWith('/tclrega.exe')) {
        calls.set('rega', (calls.get('rega') ?? 0) + 1);
        if (regaDown) return void response.writeHead(503).end();
        const source = Buffer.concat(chunks).toString('latin1');
        const MARK = '\n\t~';
        const reply = (records: string[]) => send(`${records.map((record) => MARK + record).join('')}${MARK}end\r\n<xml><exec>/tclrega.exe</exec></xml>`, 'text/plain');
        const asText = (value: RegaValue, valueType?: number) => (typeof value === 'boolean' ? String(value) : valueType === 4 ? Number(value).toFixed(6) : String(value));
        if (noTimestamps && source.includes('Timestamp()')) return send(`${MARK}now\t${clock()}\r\n<xml><exec>/tclrega.exe</exec></xml>`, 'text/plain');
        // Setzen oder Ausführen: dom.GetObject(…).State(…) oder .ProgramExecute()
        const target = /dom\.GetObject\(("[^"]*"|\d+)\)/.exec(source)?.[1];
        if (target && (source.includes('.State(') || source.includes('.ProgramExecute()'))) {
          const value = source.includes('.ProgramExecute()') ? '' : /\.State\((.*)\); Write/.exec(source)![1]!;
          regaWritten.push({ object: target, value });
          const key = target.startsWith('"') ? target.slice(1, -1) : `sysvar.${target}`;
          const entry = rega.get(key);
          const program = PROGRAMS.some((each) => String(each.id) === target);
          if (entry && value) {
            entry.value = value === 'true' ? true : value === 'false' ? false : value.startsWith('"') ? (JSON.parse(value) as string) : Number(value);
            stamp(key);
          }
          return reply(entry || program ? ['ok'] : []);
        }
        // Was nur die Logikschicht kennt
        if (source.includes('ID_PROGRAMS')) {
          return reply([
            ...REGA.filter((entry) => !entry.id).map((entry) => `dp\t${entry.valueType}\t${entry.subType}\t${entry.operations}\t${entry.unit ?? ''}\t${entry.list ?? ''}\t${entry.name}`),
            ...REGA.filter((entry) => entry.id).map((entry) => `sysvar\t${entry.id}\t${entry.valueType}\t${entry.subType}\t${entry.unit ?? ''}\t${entry.list ?? ''}\t${entry.name}`),
            ...PROGRAMS.map((entry) => `program\t${entry.id}\t${entry.name}`),
          ]);
        }
        // Der Stand der Werte, wie ihn die Logikschicht als Text nennt: Wahrheitswerte ausgeschrieben, Kommazahlen sechsstellig – mit `since` nur das seither Gemeldete
        if (source.includes('ID_DATAPOINTS')) {
          const since = /integer since = (\d+);/.exec(source)?.[1];
          const fresh = (name: string) => since === undefined || (stamps.get(name) ?? 0) >= Number(since);
          const records = since === undefined ? [] : [`now\t${clock()}`];
          if (fresh('Anwesenheit')) records.push('Anwesenheit\ttrue', 'AL-NEQ0000001:0.DEVICE_UNREACH\tfalse');
          for (const entry of DEVICES) {
            for (const [key, value] of Object.entries(values.get(entry.address)!)) {
              if (!fresh(`${entry.address}.${key}`)) continue;
              const type = (entry.description[key] as { TYPE?: string }).TYPE;
              records.push(`Platzhalter.${entry.address}.${key}\t${typeof value === 'boolean' ? String(value) : type === 'FLOAT' ? Number(value).toFixed(6) : String(value)}`);
            }
            if (since === undefined) for (const key of Object.keys(entry.description)) if (!(key in values.get(entry.address)!)) records.push(`Platzhalter.${entry.address}.${key}\t`);
          }
          for (const [key, entry] of rega) if (fresh(key)) records.push(`${key}\t${asText(entry.value, entry.valueType)}`);
          lastValueCount = records.length - (since === undefined ? 0 : 1);
          return reply(records);
        }
        // Die Namen der Kanäle, wie sie das Namensskript ausgibt, samt dem Anhang der echten Zentrale
        return send(`${[...DEVICES, { address: 'CUX2801001:1', name: 'Gartenpumpe' }].map((entry) => `${entry.address}\t${entry.name}`).join('\r\n')}\r\n<xml><exec>/tclrega.exe</exec><sessionId></sessionId></xml>`, 'text/plain');
      }
      try {
        const { method, params } = decodeCall(Buffer.concat(chunks).toString('utf8'));
        calls.set(method, (calls.get(method) ?? 0) + 1);
        send(encodeResponse(answer(method, params)));
      } catch (error) {
        send(encodeFault(error instanceof Fault ? error.code : -1, error instanceof Error ? error.message : String(error)));
      }
    });
  });
  await new Promise<void>((ready) => server.listen(port, '127.0.0.1', ready));

  return {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    written,
    set: (address, key, value) => {
      values.get(address)![key] = value;
      stamp(`${address}.${key}`);
    },
    setRega: (name, value) => {
      rega.get(name)!.value = value;
      stamp(name);
    },
    regaWritten,
    lastValueCount: () => lastValueCount,
    advance: (seconds) => void (offset += seconds),
    setNoTimestamps: (none) => void (noTimestamps = none),
    registrations: () => registrations,
    calls,
    setDown: (next) => void (down = next),
    setRegaDown: (next) => void (regaDown = next),
    requireLogin: (username, password) => void (login = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`),
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

class Fault extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}
