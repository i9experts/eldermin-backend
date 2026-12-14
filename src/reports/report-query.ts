import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { DatasetDef, FieldDef, datasetByKey, fieldVisible } from './report-datasets';

// Turns a report-builder request into a Mongo query using only the
// catalogue in report-datasets.ts. Every field key, operator and value is
// checked and typed here; nothing from the request reaches Mongo as-is.

export interface ReportFilter { field: string; op: string; value?: any; value2?: any }
export interface GroupSpec { field: string; dateUnit?: 'day' | 'month' | 'year' }
export interface AggregateSpec { fn: 'count' | 'sum' | 'avg' | 'min' | 'max'; field?: string }
export interface ReportConfig {
  dataset: string;
  columns: string[];
  filters?: ReportFilter[];
  sort?: { field: string; dir: 'asc' | 'desc' };
  groupBy?: GroupSpec[];
  aggregates?: AggregateSpec[];
}

export interface ValidatedReport {
  ds: DatasetDef;
  columns: FieldDef[];
  filters: { f: FieldDef; op: string; value?: any; value2?: any }[];
  sort?: { field: string; dir: 'asc' | 'desc' };
  groupBy: { f: FieldDef; dateUnit?: 'day' | 'month' | 'year' }[];
  aggregates: { fn: AggregateSpec['fn']; f?: FieldDef; alias: string; label: string }[];
}

/** Pakistan Standard Time (UTC+5, no daylight saving) - dates in filters and grouping are school-local. */
export const TZ_OFFSET_MIN = 300;
export const TZ = '+05:00';

export const OPS: Record<string, string[]> = {
  string: ['contains', 'eq', 'ne', 'startsWith', 'in', 'notIn', 'empty', 'notEmpty'],
  enum: ['in', 'notIn', 'empty', 'notEmpty'],
  number: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'empty', 'notEmpty'],
  money: ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'between', 'empty', 'notEmpty'],
  date: ['on', 'before', 'after', 'between', 'today', 'lastNDays', 'thisMonth', 'lastMonth', 'thisYear', 'empty', 'notEmpty'],
  boolean: ['isTrue', 'isFalse'],
};

const MAX_COLUMNS = 30, MAX_FILTERS = 20, MAX_IN = 200;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isMulti = (f: FieldDef) => Array.isArray(f.path);
const paths = (f: FieldDef) => (Array.isArray(f.path) ? f.path : [f.path]);
export const groupable = (f: FieldDef) => !f.noGroup && !isMulti(f) && !f.guardian;

function field(ds: DatasetDef, key: any, role: string | undefined, what: string): FieldDef {
  const f = ds.fields.find((x) => x.key === key);
  if (!f) throw new BadRequestException(`Unknown ${what} "${String(key).slice(0, 40)}" for ${ds.label}`);
  if (!fieldVisible(f, role)) throw new ForbiddenException(`You don't have access to the ${f.label} field`);
  return f;
}

export function validateConfig(cfg: ReportConfig, role?: string): ValidatedReport {
  const ds = datasetByKey(String(cfg?.dataset || ''));
  if (!ds) throw new BadRequestException('Choose what the report is about');
  if (!ds.roles.includes(role as any)) throw new ForbiddenException(`You don't have access to ${ds.label} reports`);

  const groupBy = (cfg.groupBy || []).slice(0, 3).map((g) => {
    const f = field(ds, g?.field, role, 'group-by field');
    if (!groupable(f)) throw new BadRequestException(`Can't group by ${f.label}`);
    const dateUnit = f.type === 'date' ? (['day', 'month', 'year'].includes(String(g.dateUnit)) ? g.dateUnit : 'month') : undefined;
    return { f, dateUnit };
  });

  const aggregates = groupBy.length
    ? (cfg.aggregates?.length ? cfg.aggregates : [{ fn: 'count' as const }]).slice(0, 10).map((a) => {
      if (!['count', 'sum', 'avg', 'min', 'max'].includes(a?.fn)) throw new BadRequestException(`Unknown summary "${String(a?.fn).slice(0, 20)}"`);
      if (a.fn === 'count') return { fn: a.fn, alias: 'count', label: 'Count' };
      const f = field(ds, a.field, role, 'summary field');
      if (f.type !== 'number' && f.type !== 'money') throw new BadRequestException(`Can only ${a.fn} a number field, not ${f.label}`);
      const word = { sum: 'Total', avg: 'Average', min: 'Lowest', max: 'Highest' }[a.fn];
      return { fn: a.fn, f, alias: `${a.fn}_${f.key}`, label: `${word} ${f.label}` };
    })
    : [];

  const colKeys = Array.isArray(cfg.columns) ? cfg.columns : [];
  if (!groupBy.length && !colKeys.length) throw new BadRequestException('Choose at least one column');
  if (colKeys.length > MAX_COLUMNS) throw new BadRequestException(`At most ${MAX_COLUMNS} columns`);
  const columns = [...new Set(colKeys)].map((k) => field(ds, k, role, 'column'));

  const rawFilters = Array.isArray(cfg.filters) ? cfg.filters : [];
  if (rawFilters.length > MAX_FILTERS) throw new BadRequestException(`At most ${MAX_FILTERS} filters`);
  const filters = rawFilters.map((x) => {
    const f = field(ds, x?.field, role, 'filter field');
    const op = String(x?.op || '');
    let allowed = OPS[f.type];
    if (f.presence) allowed = OPS.boolean;
    if (isMulti(f) || f.guardian) allowed = ['contains', 'empty', 'notEmpty'];
    if (f.lookup) allowed = ['in', 'notIn', 'empty', 'notEmpty'];
    if (!allowed.includes(op)) throw new BadRequestException(`"${op}" can't be used on ${f.label}`);
    return { f, op, value: x.value, value2: x.value2 };
  });

  let sort: ValidatedReport['sort'];
  if (cfg.sort?.field) {
    const dir = cfg.sort.dir === 'desc' ? 'desc' : 'asc';
    const key = String(cfg.sort.field);
    const ok = groupBy.length ? groupBy.some((g) => g.f.key === key) || aggregates.some((a) => a.alias === key) : ds.fields.some((f) => f.key === key && fieldVisible(f, role) && !f.guardian);
    if (!ok) throw new BadRequestException(`Can't sort by "${key.slice(0, 40)}"`);
    sort = { field: key, dir };
  }
  return { ds, columns, filters, sort, groupBy, aggregates };
}

// ── Filters → $match ──────────────────────────────────────────────────────
/** Start of a school-local calendar day 'YYYY-MM-DD' as a UTC instant. */
export function localDayStart(ymd: string): Date {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) throw new BadRequestException(`"${String(ymd).slice(0, 20)}" is not a date (use YYYY-MM-DD)`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) - TZ_OFFSET_MIN * 60000);
  if (isNaN(d.getTime())) throw new BadRequestException(`"${ymd}" is not a valid date`);
  return d;
}
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86400000);
/** School-local calendar parts of an instant. */
const localParts = (now: Date) => { const l = new Date(now.getTime() + TZ_OFFSET_MIN * 60000); return { y: l.getUTCFullYear(), m: l.getUTCMonth(), d: l.getUTCDate() }; };
const localDate = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d) - TZ_OFFSET_MIN * 60000);

function num(v: any, label: string): number {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(/,/g, ''));
  if (v === '' || v === null || v === undefined || !isFinite(n)) throw new BadRequestException(`${label}: "${String(v).slice(0, 20)}" is not a number`);
  return n;
}
function strList(v: any, f: FieldDef): string[] {
  const list = (Array.isArray(v) ? v : [v]).map((x) => String(x ?? '').trim()).filter(Boolean).slice(0, MAX_IN);
  if (!list.length) throw new BadRequestException(`${f.label}: choose at least one value`);
  if (f.type === 'enum' && f.options) {
    const bad = list.find((x) => !f.options!.some((o) => o.value === x));
    if (bad) throw new BadRequestException(`${f.label}: "${bad.slice(0, 30)}" isn't an option`);
  }
  return list;
}

export function buildMatch(v: ValidatedReport, now: Date = new Date()): Record<string, any>[] {
  const out: Record<string, any>[] = [];
  for (const { f, op, value, value2 } of v.filters) {
    const p = paths(f)[0];
    const exact = (s: string) => new RegExp(`^\\s*${escapeRe(s)}\\s*$`, 'i');
    switch (op) {
      case 'contains': {
        const s = String(value ?? '').trim();
        if (!s) throw new BadRequestException(`${f.label}: type something to search for`);
        const re = new RegExp(escapeRe(s.slice(0, 100)), 'i');
        if (isMulti(f)) {
          // "Ali Khan" across first + last name: every word must appear in one of them.
          const words = s.split(/\s+/).slice(0, 5);
          out.push({ $and: words.map((w) => ({ $or: paths(f).map((x) => ({ [x]: new RegExp(escapeRe(w), 'i') })) })) });
        } else out.push({ [p]: re });
        break;
      }
      case 'startsWith': out.push({ [p]: new RegExp(`^\\s*${escapeRe(String(value ?? '').slice(0, 100))}`, 'i') }); break;
      case 'eq':
        if (f.type === 'number' || f.type === 'money') out.push({ [p]: num(value, f.label) });
        else out.push({ [p]: exact(String(value ?? '').slice(0, 100)) });
        break;
      case 'ne':
        if (f.type === 'number' || f.type === 'money') out.push({ [p]: { $ne: num(value, f.label) } });
        else out.push({ [p]: { $not: exact(String(value ?? '').slice(0, 100)) } });
        break;
      case 'in': case 'notIn': {
        const list = strList(value, f);
        if (f.lookup || f.type === 'enum') out.push({ [p]: op === 'in' ? { $in: list } : { $nin: list } });
        // Free-text values match case-insensitively ("grade 3 " = "Grade 3"), as one pattern per value.
        else out.push(op === 'in' ? { $or: list.map((x) => ({ [p]: exact(x) })) } : { $nor: list.map((x) => ({ [p]: exact(x) })) });
        break;
      }
      case 'gt': out.push({ [p]: { $gt: num(value, f.label) } }); break;
      case 'gte': out.push({ [p]: { $gte: num(value, f.label) } }); break;
      case 'lt': out.push({ [p]: { $lt: num(value, f.label) } }); break;
      case 'lte': out.push({ [p]: { $lte: num(value, f.label) } }); break;
      case 'between':
        if (f.type === 'date') out.push({ [p]: { $gte: localDayStart(value), $lt: addDays(localDayStart(value2), 1) } });
        else out.push({ [p]: { $gte: num(value, f.label), $lte: num(value2, f.label) } });
        break;
      case 'on': { const d = localDayStart(value); out.push({ [p]: { $gte: d, $lt: addDays(d, 1) } }); break; }
      case 'before': out.push({ [p]: { $lt: localDayStart(value) } }); break;
      case 'after': out.push({ [p]: { $gte: addDays(localDayStart(value), 1) } }); break;
      case 'today': { const t = localParts(now); const d = localDate(t.y, t.m, t.d); out.push({ [p]: { $gte: d, $lt: addDays(d, 1) } }); break; }
      case 'lastNDays': {
        const n = Math.min(3660, Math.max(1, Math.round(num(value, f.label))));
        const t = localParts(now); const end = addDays(localDate(t.y, t.m, t.d), 1);
        out.push({ [p]: { $gte: addDays(end, -n), $lt: end } });
        break;
      }
      case 'thisMonth': { const t = localParts(now); out.push({ [p]: { $gte: localDate(t.y, t.m, 1), $lt: localDate(t.y, t.m + 1, 1) } }); break; }
      case 'lastMonth': { const t = localParts(now); out.push({ [p]: { $gte: localDate(t.y, t.m - 1, 1), $lt: localDate(t.y, t.m, 1) } }); break; }
      case 'thisYear': { const t = localParts(now); out.push({ [p]: { $gte: localDate(t.y, 0, 1), $lt: localDate(t.y + 1, 0, 1) } }); break; }
      case 'isTrue': out.push(f.presence ? { [p]: { $nin: [null, ''] } } : { [p]: true }); break;
      case 'isFalse': out.push(f.presence ? { [p]: { $in: [null, ''] } } : { [p]: { $ne: true } }); break;
      case 'empty':
        if (isMulti(f)) out.push({ $and: paths(f).map((x) => ({ [x]: { $in: [null, ''] } })) });
        else out.push({ [p]: { $in: [null, ''] } });
        break;
      case 'notEmpty':
        if (isMulti(f)) out.push({ $or: paths(f).map((x) => ({ [x]: { $nin: [null, ''] } })) });
        else out.push({ [p]: { $nin: [null, ''] } });
        break;
    }
  }
  return out;
}

// ── Projection, sorting and row formatting ────────────────────────────────
export function projection(v: ValidatedReport): Record<string, 1> {
  const proj: Record<string, 1> = {};
  for (const f of v.columns) {
    if (f.guardian) proj.guardians = 1;
    else for (const p of paths(f)) proj[p] = 1;
  }
  return proj;
}

export function flatSort(v: ValidatedReport): Record<string, 1 | -1> {
  const s = v.sort ?? v.ds.defaultSort;
  const f = v.ds.fields.find((x) => x.key === s.field)!;
  const dir = s.dir === 'desc' ? -1 : 1;
  const out: Record<string, 1 | -1> = {};
  for (const p of paths(f)) out[p] = dir;
  out._id = 1; // stable order
  return out;
}

const getPath = (doc: any, path: string) => path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), doc);

export function cellValue(f: FieldDef, doc: any, campusNames: Map<string, string>): any {
  if (f.guardian) {
    const list: any[] = Array.isArray(doc.guardians) ? doc.guardians : [];
    const g = list.find((x) => x?.isPrimary) ?? list[0];
    return g?.[f.guardian] ?? null;
  }
  if (isMulti(f)) return paths(f).map((p) => getPath(doc, p)).filter((x) => x != null && String(x).trim()).join(' ') || null;
  const raw = getPath(doc, f.path as string);
  if (f.lookup === 'campus') return raw ? campusNames.get(String(raw)) ?? null : null;
  if (f.presence) return raw != null && raw !== '';
  if (raw == null || raw === '') return f.type === 'boolean' ? false : null;
  if (f.type === 'date') { const d = new Date(raw); return isNaN(d.getTime()) ? null : d.toISOString(); }
  if (f.type === 'number' || f.type === 'money') return typeof raw === 'number' ? raw : Number(raw);
  if (f.type === 'boolean') return !!raw;
  return String(raw);
}

// ── Grouping ──────────────────────────────────────────────────────────────
export function groupStages(v: ValidatedReport): any[] {
  const _id: Record<string, any> = {};
  v.groupBy.forEach((g, i) => {
    const p = `$${g.f.path as string}`;
    if (g.f.type === 'date') {
      const format = g.dateUnit === 'day' ? '%Y-%m-%d' : g.dateUnit === 'year' ? '%Y' : '%Y-%m';
      _id[`g${i}`] = { $dateToString: { format, date: p, timezone: TZ } };
    } else _id[`g${i}`] = p;
  });
  const group: Record<string, any> = { _id };
  for (const a of v.aggregates) {
    group[a.alias] = a.fn === 'count' ? { $sum: 1 } : { [`$${a.fn}`]: `$${a.f!.path as string}` };
  }
  const dir = v.sort?.dir === 'desc' ? -1 : 1;
  let sort: Record<string, 1 | -1>;
  if (v.sort && v.aggregates.some((a) => a.alias === v.sort!.field)) sort = { [v.sort.field]: dir };
  else if (v.sort) { const i = v.groupBy.findIndex((g) => g.f.key === v.sort!.field); sort = { [`_id.g${i}`]: dir }; }
  else sort = Object.fromEntries(v.groupBy.map((_, i) => [`_id.g${i}`, 1]));
  return [{ $group: group }, { $sort: sort }];
}

export function groupColumns(v: ValidatedReport) {
  return [
    ...v.groupBy.map((g) => ({ key: g.f.key, label: g.f.label + (g.dateUnit ? ` (${g.dateUnit})` : ''), type: g.f.type === 'date' ? 'string' : g.f.type })),
    ...v.aggregates.map((a) => ({ key: a.alias, label: a.label, type: a.fn === 'count' ? 'number' : a.f!.type })),
  ];
}

export function groupRow(v: ValidatedReport, doc: any, campusNames: Map<string, string>) {
  const row: Record<string, any> = {};
  v.groupBy.forEach((g, i) => {
    let val = doc._id?.[`g${i}`];
    if (g.f.lookup === 'campus') val = val ? campusNames.get(String(val)) ?? 'Unknown campus' : null;
    if (g.f.type === 'boolean') val = !!val;
    row[g.f.key] = val === undefined || val === '' ? null : val;
  });
  for (const a of v.aggregates) row[a.alias] = typeof doc[a.alias] === 'number' ? Math.round(doc[a.alias] * 100) / 100 : doc[a.alias] ?? null;
  return row;
}
