import { type DatapointValue, InvalidInput } from '@culinola/sdk';
import { RpcDouble, type RpcValue } from './xmlrpc.ts';

/** Ein Kanal eines Geräts, wie ihn die Zentrale in ihrer Geräteliste führt. */
export interface Channel {
  /** Adresse des Kanals: Seriennummer des Geräts und Kanalnummer, "NEQ0370539:1". */
  address: string;
  /** Art des Kanals ("SWITCH") und des Geräts, zu dem er gehört ("HM-LC-Sw1-DR"). */
  type: string;
  parentType: string;
  version: number;
}

/** Ein Wert eines Kanals laut Beschreibung der Zentrale. */
export interface Param {
  key: string;
  type: string;
  /** Bitfeld: 1 lesbar, 2 schreibbar, 4 meldet Änderungen. */
  operations: number;
  unit?: string;
  /** Bei Auswahlwerten die Texte zu den Zahlen. */
  valueList?: string[];
}

/** Ein Datenpunkt von Culinola, der an einem Wert der Zentrale hängt. */
export interface Point {
  id: string;
  address: string;
  key: string;
  type: string;
  label: string;
  unit?: string;
  /** Faktor zwischen dem Wert der Zentrale und dem gezeigten: Stellungen reisen als 0 bis 1 und heißen hier 0 bis 100 %. */
  factor: number;
  writable: boolean;
  valueList?: string[];
  /**
   * Nur bei Datenpunkten, die allein die Logikschicht kennt: wie sie dort heißen. Bei Gerätewerten der Kanal samt
   * Schnittstelle ("CUxD.CUX2801001:1"), bei Systemvariablen und Programmen die Nummer des Objekts.
   */
  rega?: string;
}

/** Die Werte, nach denen ein Kanal heißt: Sie tragen seinen Namen ohne Zusatz. */
const PRIMARY = new Set(['STATE', 'LEVEL']);
const READABLE = 1;
const WRITABLE = 2;
const EVENTS = 4;

const text = (value: RpcValue | undefined) => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '');

/** Liest aus der Geräteliste die Kanäle, die Werte führen. Geräte selbst und Kanäle ohne Werte bleiben draußen. */
export function channelsFrom(devices: RpcValue): Channel[] {
  if (!Array.isArray(devices)) return [];
  const channels: Channel[] = [];
  for (const entry of devices) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const address = text(entry['ADDRESS']);
    const paramsets = Array.isArray(entry['PARAMSETS']) ? entry['PARAMSETS'].map(text) : [];
    if (!address.includes(':') || !paramsets.includes('VALUES')) continue;
    channels.push({ address, type: text(entry['TYPE']), parentType: text(entry['PARENT_TYPE']), version: Number(entry['VERSION'] ?? 0) || 0 });
  }
  return channels;
}

/** Kanäle gleicher Art haben dieselben Werte – ihre Beschreibung muss nur einmal geholt werden. */
export const descriptionKey = (channel: Channel) => `${channel.parentType}|${channel.type}|${channel.version}`;

/** Liest die Beschreibung der Werte eines Kanals. */
export function paramsFrom(description: RpcValue): Param[] {
  if (!description || typeof description !== 'object' || Array.isArray(description)) return [];
  const params: Param[] = [];
  for (const [key, raw] of Object.entries(description)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const unit = text(raw['UNIT']).trim();
    const list = Array.isArray(raw['VALUE_LIST']) ? raw['VALUE_LIST'].map(text) : undefined;
    params.push({ key, type: text(raw['TYPE']).toUpperCase(), operations: Number(raw['OPERATIONS'] ?? 0) || 0, ...(unit ? { unit } : {}), ...(list?.length ? { valueList: list } : {}) });
  }
  return params.sort((a, b) => a.key.localeCompare(b.key));
}

/** Kennung eines Datenpunkts: Adresse und Name des Werts, "NEQ0370539.1.STATE". */
export const pointId = (address: string, key: string) => `${address}.${key}`.replace(/:/g, '.').replace(/[^\w.-]+/g, '_');

/**
 * Die Datenpunkte eines Kanals. Übernommen wird, was sich lesen lässt oder Änderungen meldet; reine Auslöser
 * (Tastendruck, Testlauf) haben keinen Stand und bleiben draußen. `name` ist der Name des Kanals in der Zentrale.
 */
export function pointsOf(channel: Channel, params: Param[], name?: string): Point[] {
  return params
    .filter((param) => param.type !== 'ACTION' && (param.operations & (READABLE | EVENTS)) !== 0)
    .map((param) => {
      // "100%" ist die Schreibweise der Zentrale für Werte von 0 bis 1, die als Prozent gemeint sind
      const percent = param.unit === '100%';
      const unit = percent ? '%' : param.unit;
      const base = name?.trim() || channel.address;
      return {
        id: pointId(channel.address, param.key),
        address: channel.address,
        key: param.key,
        type: param.type,
        label: PRIMARY.has(param.key) && name?.trim() ? base : `${base} ${param.key}`,
        factor: percent ? 100 : 1,
        writable: (param.operations & WRITABLE) !== 0,
        ...(unit ? { unit } : {}),
        ...(param.valueList ? { valueList: param.valueList } : {}),
      };
    });
}

/** Ein Wert der Zentrale, wie Culinola ihn zeigt. Was sich nicht deuten lässt, ergibt `undefined`. */
export function toValue(point: Pick<Point, 'type' | 'factor' | 'valueList'>, raw: RpcValue): DatapointValue | undefined {
  if (point.type === 'BOOL') return typeof raw === 'boolean' ? raw : typeof raw === 'number' ? raw !== 0 : undefined;
  if (point.type === 'ENUM') return typeof raw === 'number' ? (point.valueList?.[raw] ?? raw) : typeof raw === 'string' ? raw : undefined;
  if (point.type === 'FLOAT' || point.type === 'INTEGER') return typeof raw === 'number' ? Math.round(raw * point.factor * 1e6) / 1e6 : undefined;
  return typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean' ? raw : undefined;
}

/**
 * Was an die Zentrale geht, wenn ein Datenpunkt gesetzt werden soll: der Name des Werts und der Wert in der
 * Art, die die Zentrale erwartet. Fahren (`up`, `down`, `stop`) gilt für Stellungen: ganz auf, ganz zu, anhalten.
 */
export function toRpc(point: Pick<Point, 'id' | 'key' | 'type' | 'factor' | 'valueList'>, value: DatapointValue): { key: string; value: RpcValue | RpcDouble } {
  const refuse = (): never => {
    throw new InvalidInput(`Der Wert ${JSON.stringify(value)} passt nicht zum Datenpunkt "${point.id}".`);
  };
  if (point.key === 'LEVEL' && typeof value === 'string' && ['up', 'down', 'stop'].includes(value)) {
    return value === 'stop' ? { key: 'STOP', value: true } : { key: 'LEVEL', value: new RpcDouble(value === 'up' ? 1 : 0) };
  }
  if (point.type === 'BOOL') {
    if (typeof value === 'boolean') return { key: point.key, value };
    if (typeof value === 'number') return { key: point.key, value: value !== 0 };
    return refuse();
  }
  if (point.type === 'FLOAT' || point.type === 'INTEGER') {
    // Ein Schalter an einer Stellung: ein ist ganz auf, aus ist ganz zu
    const wanted = typeof value === 'boolean' ? (value ? point.factor : 0) : typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    if (typeof wanted !== 'number' || !Number.isFinite(wanted)) return refuse();
    const scaled = (wanted as number) / point.factor;
    return { key: point.key, value: point.type === 'FLOAT' ? new RpcDouble(scaled) : Math.round(scaled) };
  }
  if (point.type === 'ENUM') {
    const index = typeof value === 'number' ? value : typeof value === 'string' ? (point.valueList?.indexOf(value) ?? -1) : -1;
    if (!Number.isInteger(index) || index < 0) return refuse();
    return { key: point.key, value: index };
  }
  if (value === null) return refuse();
  return { key: point.key, value: String(value) };
}

/**
 * Das Skript, mit dem die Zentrale die Namen ihrer Kanäle nennt – je Zeile Adresse, Tabulator, Name. Die Namen
 * kennt nur ihre Logikschicht, nicht die Geräteschnittstelle.
 */
export const NAMES_SCRIPT = 'string id; foreach(id, dom.GetObject(ID_CHANNELS).EnumUsedIDs()) { var channel = dom.GetObject(id); if (channel) { WriteLine(channel.Address() # "\\t" # channel.Name()); } }';

/** Liest die Antwort auf das Skript; hinter den Zeilen hängt die Zentrale einen XML-Anhang an, der nicht dazugehört. */
export function parseNames(output: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const line of output.split('<xml>')[0]!.split(/\r?\n/)) {
    const [address, name] = line.split('\t');
    if (address?.includes(':') && name?.trim()) names.set(address.trim(), name.trim());
  }
  return names;
}

/**
 * Trennt in der Ausgabe der Skripte die Einträge. Ein Zeilenumbruch allein genügt nicht: Der Text einer
 * Systemvariable darf selbst Zeilen haben.
 */
const MARK = '\n\t~';
/** So steht die Marke im Skript. */
const MARK_IN_SCRIPT = '"\\n\\t~"';
/** Der letzte Eintrag jeder Ausgabe: Fehlt er, hat die Logikschicht das Skript unterwegs abgebrochen. */
const END = `Write(${MARK_IN_SCRIPT} # "end");`;

/**
 * Die Einträge einer Ausgabe, je Eintrag die Felder zwischen den Tabulatoren. `complete` sagt, ob das Skript bis
 * zum Ende gelaufen ist; was danach kommt – die Zentrale hängt einen XML-Anhang an –, gehört nicht dazu.
 */
export function parseRecords(output: string): { records: string[][]; complete: boolean } {
  const end = output.indexOf(`${MARK}end`);
  const body = end < 0 ? output : output.slice(0, end);
  return { records: body.split(MARK).slice(1).map((record) => record.split('\t')), complete: end >= 0 };
}

/**
 * Das Skript, mit dem die Zentrale den Stand der Werte in einem Zug nennt – der Gerätewerte als
 * "Schnittstelle.Adresse.Wert", der Systemvariablen als "sysvar.Nummer". Ihre Logikschicht führt den Stand ohnehin
 * mit; das kostet sie einen Bruchteil dessen, was eine Abfrage Kanal für Kanal kostet.
 *
 * Mit `since` (Sekunden seit 1970 nach der Uhr der Zentrale) nennt sie nur, was seither gemeldet wurde, und vorweg
 * ihre eigene Uhrzeit: Die meiste Zeit ist die Antwort dann leer. Ohne `since` nennt sie alles – für Zentralen,
 * deren Logikschicht die Zeitstempel nicht kennt.
 */
export function valuesScript(since?: number): string {
  // Ohne `since` ohne Bedingung – ein Block ohne `if` ist im Skript der Zentrale nicht vorgesehen
  const when = (object: string, then: string) => (since === undefined ? then : `if (${object}.Timestamp().ToInteger() >= since) { ${then} }`);
  return [
    since === undefined ? 'string id;' : `integer since = ${Math.max(0, Math.floor(since))}; string id; Write(${MARK_IN_SCRIPT} # "now\\t" # system.Date("%F %T").ToTime().ToInteger());`,
    `foreach(id, dom.GetObject(ID_DATAPOINTS).EnumUsedIDs()) { var d = dom.GetObject(id); if (d) { ${when('d', `Write(${MARK_IN_SCRIPT} # d.Name() # "\\t" # d.Value());`)} } }`,
    `foreach(id, dom.GetObject(ID_SYSTEM_VARIABLES).EnumUsedIDs()) { var s = dom.GetObject(id); if (s) { ${when('s', `Write(${MARK_IN_SCRIPT} # "sysvar." # id # "\\t" # s.Value());`)} } }`,
    END,
  ].join(' ');
}

/** Gerätename aus der Logikschicht zerlegt: "BidCos-RF.NEQ0370539:1.STATE" – Schnittstelle, Adresse, Name des Werts. */
function splitName(name: string): { iface: string; address: string; key: string } | undefined {
  const first = name.indexOf('.');
  const last = name.lastIndexOf('.');
  // Systemwerte ohne Geräteadresse ("Anwesenheit", "AL-NEQ1:0.DEVICE_UNREACH") passen nicht
  if (first < 1 || last <= first || !name.slice(first + 1, last).includes(':')) return undefined;
  return { iface: name.slice(0, first), address: name.slice(first + 1, last), key: name.slice(last + 1) };
}

/**
 * Liest die Antwort auf `valuesScript`: Kennung des Datenpunkts und sein Stand als Text, dazu die Uhrzeit der
 * Zentrale, wenn nach ihr gefragt war.
 */
export function parseValues(output: string): { values: Map<string, string>; now?: number; complete: boolean } {
  const { records, complete } = parseRecords(output);
  const values = new Map<string, string>();
  let now: number | undefined;
  for (const [name = '', ...rest] of records) {
    const text = rest.join('\t').trim();
    if (name === 'now') {
      if (/^\d+$/.test(text)) now = Number(text);
    } else if (/^sysvar\.\d+$/.test(name)) values.set(name, text);
    else {
      const parts = splitName(name);
      if (parts && rest.length) values.set(pointId(parts.address, parts.key), text);
    }
  }
  return { values, ...(now !== undefined ? { now } : {}), complete };
}

/**
 * Die Schnittstellen, deren Geräte Culinola über XML-RPC liest. Alles andere – CUxD, die virtuellen Geräte von
 * Homematic IP – kennt nur die Logikschicht.
 */
const OWN_INTERFACES = ['BidCos-RF', 'HmIP-RF', 'BidCos-Wired'];

/**
 * Das Skript, mit dem die Logikschicht nennt, was die Geräteschnittstellen nicht kennen: die Gerätewerte der
 * übrigen Schnittstellen, die Systemvariablen und die Programme – je mit Art, Einheit und Auswahltexten.
 * Gerätewerte heißen "Schnittstelle.Adresse:Kanal.Wert"; die Servicemeldungen ("AL-NEQ1:0.STICKY_UNREACH") haben
 * den Doppelpunkt vor dem ersten Punkt und bleiben draußen – eine CCU3 hat davon Hunderte.
 */
export const OBJECTS_SCRIPT = [
  'string id; string n;',
  `foreach(id, dom.GetObject(ID_DATAPOINTS).EnumUsedIDs()) { var d = dom.GetObject(id); if (d) { n = d.Name(); if (${OWN_INTERFACES.map((name) => `(n.Find("${name}.") != 0)`).join(' && ')} && (n.Find(".") > 0) && (n.Find(".") < n.Find(":"))) { Write(${MARK_IN_SCRIPT} # "dp\\t" # d.ValueType() # "\\t" # d.ValueSubType() # "\\t" # d.Operations() # "\\t" # d.ValueUnit() # "\\t" # d.ValueList() # "\\t" # n); } } }`,
  `foreach(id, dom.GetObject(ID_SYSTEM_VARIABLES).EnumUsedIDs()) { var s = dom.GetObject(id); if (s) { Write(${MARK_IN_SCRIPT} # "sysvar\\t" # id # "\\t" # s.ValueType() # "\\t" # s.ValueSubType() # "\\t" # s.ValueUnit() # "\\t" # s.ValueList() # "\\t" # s.Name()); } }`,
  `foreach(id, dom.GetObject(ID_PROGRAMS).EnumUsedIDs()) { var p = dom.GetObject(id); if (p) { Write(${MARK_IN_SCRIPT} # "program\\t" # id # "\\t" # p.Name()); } }`,
  END,
].join(' ');

/** Die Art eines Werts nach den Zahlen der Logikschicht – dieselben Namen, die die Geräteschnittstellen benutzen. */
function regaType(valueType: string, subType: string): string {
  if (valueType === '2') return 'BOOL';
  if (valueType === '4') return 'FLOAT';
  if (valueType === '16' && subType === '29') return 'ENUM';
  if (valueType === '8' || valueType === '16') return 'INTEGER';
  return 'STRING';
}

const listOf = (text: string) => (text.trim() ? text.split(';') : undefined);

/**
 * Liest die Antwort auf `OBJECTS_SCRIPT` und macht daraus Datenpunkte: Gerätewerte wie die der
 * Geräteschnittstellen, Systemvariablen als "sysvar.Nummer", Programme als "program.Nummer". `names` sind die
 * Namen der Kanäle.
 */
export function regaPointsFrom(output: string, names: Map<string, string>): { points: Point[]; complete: boolean } {
  const { records, complete } = parseRecords(output);
  const points: Point[] = [];
  for (const [kind, ...fields] of records) {
    if (kind === 'dp') {
      const [valueType = '', subType = '', operations = '', unit = '', list = '', ...name] = fields;
      const parts = splitName(name.join('\t').trim());
      if (!parts) continue;
      const channel: Channel = { address: parts.address, type: '', parentType: '', version: 0 };
      const param: Param = { key: parts.key, type: regaType(valueType, subType), operations: Number(operations) || 0, ...(unit.trim() ? { unit: unit.trim() } : {}), ...(listOf(list) ? { valueList: listOf(list)! } : {}) };
      for (const point of pointsOf(channel, [param], names.get(parts.address))) points.push({ ...point, rega: `${parts.iface}.${parts.address}` });
    } else if (kind === 'sysvar') {
      const [id = '', valueType = '', subType = '', unit = '', list = '', ...name] = fields;
      const label = name.join('\t').trim();
      if (!/^\d+$/.test(id) || !label) continue;
      const type = regaType(valueType, subType);
      points.push({ id: `sysvar.${id}`, address: '', key: 'VALUE', type, label, factor: 1, writable: true, rega: id, ...(unit.trim() ? { unit: unit.trim() } : {}), ...(type === 'ENUM' && listOf(list) ? { valueList: listOf(list)! } : {}) });
    } else if (kind === 'program') {
      const [id = '', ...name] = fields;
      const label = name.join('\t').trim();
      if (/^\d+$/.test(id) && label) points.push({ id: `program.${id}`, address: '', key: 'PROGRAM', type: 'PROGRAM', label, factor: 1, writable: true, rega: id });
    }
  }
  return { points, complete };
}

/** Ein Wert als Ausdruck im Skript der Logikschicht. */
function literal(value: RpcValue | RpcDouble): string {
  if (value instanceof RpcDouble) return Number.isFinite(value.value) ? String(Number(value.value.toFixed(6))) : '0';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(Math.round(value));
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n')}"`;
}

/**
 * Das Skript, das einen Datenpunkt der Logikschicht setzt – oder ein Programm ausführt. Es meldet "ok", wenn es
 * das Objekt gefunden hat.
 */
export function writeScript(point: Pick<Point, 'id' | 'key' | 'type' | 'factor' | 'valueList' | 'writable' | 'rega'>, value: DatapointValue): string {
  const done = `Write(${MARK_IN_SCRIPT} # "ok"); } ${END}`;
  if (point.type === 'PROGRAM') return `var o = dom.GetObject(${point.rega}); if (o) { o.ProgramExecute(); ${done}`;
  const target = toRpc(point, value);
  if (target.key === point.key && !point.writable) throw new InvalidInput(`Der Datenpunkt "${point.id}" lässt sich nicht setzen.`);
  const object = point.id.startsWith('sysvar.') ? point.rega : `"${point.rega}.${target.key}"`;
  return `var o = dom.GetObject(${object}); if (o) { o.State(${literal(target.value)}); ${done}`;
}

/** Ob das Skript zum Setzen sein Objekt gefunden hat. */
export const written = (output: string) => parseRecords(output).records.some(([kind]) => kind === 'ok');

/** Ein Stand, wie ihn die Logikschicht als Text nennt, in der Art des Datenpunkts. Leer heißt: kein Stand. */
export function fromText(point: Pick<Point, 'type' | 'factor' | 'valueList'>, text: string): DatapointValue | undefined {
  // Ein leerer Text ist ein Stand, eine leere Zahl nicht
  if (point.type === 'STRING') return text;
  if (text === '') return undefined;
  if (point.type === 'BOOL') return text === 'true' ? true : text === 'false' ? false : undefined;
  if (point.type === 'FLOAT' || point.type === 'INTEGER' || point.type === 'ENUM') return Number.isFinite(Number(text)) ? toValue(point, Number(text)) : undefined;
  return text;
}
