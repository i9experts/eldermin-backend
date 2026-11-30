import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Model, Types } from 'mongoose';
import * as XLSX from 'xlsx';
import { SavedReport, SavedReportDocument } from './saved-report.schema';
import { visibleDatasets, datasetByKey, DatasetDef } from './report-datasets';
import {
  ReportConfig, ValidatedReport, validateConfig, buildMatch, projection, flatSort, cellValue,
  groupStages, groupColumns, groupRow, TZ_OFFSET_MIN,
} from './report-query';
import { resolveCampusScope } from '../auth/scope.util';
import { MODULES_ADMIN_ROLES } from '../auth/role-sets';
import { EmailService } from '../email/email.service';

export interface ReportUser { userId?: string; name?: string; role?: string; campusId?: string; tenantId?: string; schoolSlug: string }

export const PREVIEW_LIMIT = 500;
export const EXPORT_LIMIT = 20000;

export interface ReportResult {
  dataset: string;
  columns: { key: string; label: string; type: string }[];
  rows: Record<string, any>[];
  total: number;
  truncated: boolean;
  totals?: Record<string, number>;
  grouped: boolean;
  generatedAt: string;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Next school-local run time strictly after `from` for a schedule
 * (daily / weekly on dayOfWeek / monthly on dayOfMonth, at `hour`).
 */
export function nextRunAt(s: { frequency?: string; dayOfWeek?: number; dayOfMonth?: number; hour?: number }, from: Date): Date {
  const hour = Math.min(23, Math.max(0, Math.round(s.hour ?? 7)));
  const local = new Date(from.getTime() + TZ_OFFSET_MIN * 60000);
  for (let i = 0; i <= 62; i++) {
    const day = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + i, hour));
    const ok = s.frequency === 'weekly' ? day.getUTCDay() === (s.dayOfWeek ?? 1)
      : s.frequency === 'monthly' ? day.getUTCDate() === Math.min(28, Math.max(1, s.dayOfMonth ?? 1))
        : true;
    const utc = new Date(day.getTime() - TZ_OFFSET_MIN * 60000);
    if (ok && utc > from) return utc;
  }
  throw new BadRequestException('Could not work out the next run time');
}

@Injectable()
export class ReportsService {
  private logger = new Logger('ReportsService');
  private scheduleInFlight = false;
  private models: Record<string, Model<any>>;

  constructor(
    @InjectModel(SavedReport.name) private savedModel: Model<SavedReportDocument>,
    @InjectModel('Student') studentModel: Model<any>,
    @InjectModel('Staff') staffModel: Model<any>,
    @InjectModel('Invoice') invoiceModel: Model<any>,
    @InjectModel('Payment') paymentModel: Model<any>,
    @InjectModel('StudentAttendance') attendanceModel: Model<any>,
    @InjectModel('MarkEntry') markModel: Model<any>,
    @InjectModel('Applicant') applicantModel: Model<any>,
    @InjectModel('Campus') private campusModel: Model<any>,
    @InjectModel('Tenant') private tenantModel: Model<any>,
    @Optional() private email?: EmailService,
  ) {
    this.models = { Student: studentModel, Staff: staffModel, Invoice: invoiceModel, Payment: paymentModel, StudentAttendance: attendanceModel, MarkEntry: markModel, Applicant: applicantModel };
  }

  catalogue(role?: string) {
    return visibleDatasets(role).map((d) => ({
      key: d.key, label: d.label, description: d.description, defaultSort: d.defaultSort,
      fields: d.fields.map(({ key, label, type, options, distinct, lookup, presence, guardian, noGroup, default: def, path }) => ({
        key, label, type: presence ? 'boolean' : type, options, distinct: !!(distinct || lookup), default: !!def,
        groupable: !noGroup && !guardian && !Array.isArray(path),
        textOnly: !!(guardian || Array.isArray(path)), lookup: !!lookup,
      })),
    }));
  }

  // ── Scoping ───────────────────────────────────────────────────────────
  /** Tenant + always-on + campus filters for a dataset and user. */
  private async scopeFilters(ds: DatasetDef, user: ReportUser): Promise<Record<string, any>[]> {
    const out: Record<string, any>[] = [];
    if (ds.tenant === 'tenantId') {
      if (!user.tenantId || !Types.ObjectId.isValid(user.tenantId)) throw new BadRequestException('Your login has no organisation attached - sign in again');
      out.push({ tenantId: new Types.ObjectId(user.tenantId) });
    } else out.push({ schoolSlug: user.schoolSlug });
    if (ds.base) out.push(ds.base);
    // Campus-level roles only ever see their own campus (same rule as the rest of the app).
    const campusId = resolveCampusScope({ role: user.role, campusId: user.campusId } as any);
    if (campusId) {
      if ('path' in ds.campus) {
        out.push({ [ds.campus.path]: ds.campus.objectId && Types.ObjectId.isValid(campusId) ? new Types.ObjectId(campusId) : String(campusId) });
      } else {
        const ids = await this.models.Student.find({ schoolSlug: user.schoolSlug, campusId: String(campusId) }, { _id: 1 }).lean();
        out.push({ [ds.campus.viaStudent]: { $in: ids.map((s: any) => s._id) } });
      }
    }
    return out;
  }

  private async campusNames(schoolSlug: string) {
    const list = await this.campusModel.find({ schoolSlug }, { name: 1 }).lean();
    return new Map(list.map((c: any) => [String(c._id), c.name as string]));
  }

  // ── Run ───────────────────────────────────────────────────────────────
  async run(config: ReportConfig, user: ReportUser, limit = PREVIEW_LIMIT, now = new Date()): Promise<ReportResult> {
    const v = validateConfig(config, user.role);
    const model = this.models[v.ds.model];
    const match = { $and: [...(await this.scopeFilters(v.ds, user)), ...buildMatch(v, now)] };
    const campusNames = await this.campusNames(user.schoolSlug);
    const cap = Math.min(Math.max(1, limit), EXPORT_LIMIT);

    if (v.groupBy.length) {
      const docs = await model.aggregate([{ $match: match }, ...groupStages(v), { $limit: cap + 1 }]).allowDiskUse(true);
      const rows = docs.slice(0, cap).map((d: any) => groupRow(v, d, campusNames));
      return { dataset: v.ds.key, columns: groupColumns(v), rows, total: rows.length, truncated: docs.length > cap, grouped: true, generatedAt: now.toISOString() };
    }

    const [docs, total, totals] = await Promise.all([
      model.find(match, projection(v)).sort(flatSort(v)).limit(cap).lean(),
      model.countDocuments(match),
      this.columnTotals(model, match, v),
    ]);
    return {
      dataset: v.ds.key,
      columns: v.columns.map((f) => ({ key: f.key, label: f.label, type: f.presence ? 'boolean' : f.type })),
      rows: docs.map((d: any) => Object.fromEntries(v.columns.map((f) => [f.key, cellValue(f, d, campusNames)]))),
      total, truncated: total > cap, totals, grouped: false, generatedAt: now.toISOString(),
    };
  }

  /** Sums of the number/money columns over every matching record (not just the rows shown). */
  private async columnTotals(model: Model<any>, match: any, v: ValidatedReport) {
    const nums = v.columns.filter((f) => (f.type === 'money' || f.type === 'number') && !Array.isArray(f.path));
    if (!nums.length) return undefined;
    const [res] = await model.aggregate([{ $match: match }, { $group: { _id: null, ...Object.fromEntries(nums.map((f) => [f.key, { $sum: `$${f.path}` }])) } }]);
    return Object.fromEntries(nums.map((f) => [f.key, Math.round(((res as any)?.[f.key] || 0) * 100) / 100]));
  }

  /** Stored values of a field, for filter pick-lists. */
  async distinctValues(datasetKey: string, fieldKey: string, user: ReportUser): Promise<{ value: string; label: string }[]> {
    const v = validateConfig({ dataset: datasetKey, columns: [fieldKey] }, user.role);
    const f = v.columns[0];
    if (f.lookup === 'campus') {
      const names = await this.campusNames(user.schoolSlug);
      const scoped = resolveCampusScope({ role: user.role, campusId: user.campusId } as any);
      return [...names.entries()].filter(([id]) => !scoped || id === String(scoped)).map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
    }
    if (f.options) return f.options;
    if (!datasetByKey(datasetKey)!.fields.find((x) => x.key === fieldKey)?.distinct) throw new BadRequestException(`${f.label} has no list of values`);
    const match = { $and: await this.scopeFilters(v.ds, user) };
    const vals: any[] = await this.models[v.ds.model].distinct(f.path as string, match);
    return vals.filter((x) => x != null && String(x).trim()).map(String)
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).slice(0, 300).map((x) => ({ value: x, label: x }));
  }

  // ── Saved reports ─────────────────────────────────────────────────────
  private isAdmin(role?: string) { return MODULES_ADMIN_ROLES.includes(role as any); }

  async listSaved(user: ReportUser) {
    const allowed = new Set(visibleDatasets(user.role).map((d) => d.key));
    const list = await this.savedModel.find({ schoolSlug: user.schoolSlug, $or: [{ ownerId: user.userId }, { shared: true }] })
      .sort({ updatedAt: -1 }).limit(200).lean();
    return list.filter((r: any) => allowed.has(r.dataset)).map((r: any) => ({ ...r, canEdit: r.ownerId === user.userId || this.isAdmin(user.role) }));
  }

  private async loadVisible(id: string, user: ReportUser) {
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Report not found');
    const r = await this.savedModel.findOne({ _id: id, schoolSlug: user.schoolSlug });
    if (!r || (r.ownerId !== user.userId && !r.shared)) throw new NotFoundException('Report not found');
    return r;
  }

  private cleanSchedule(s: any, existing?: any) {
    if (!s || !s.enabled) return { ...(existing || {}), enabled: false, nextRunAt: undefined };
    const frequency = ['daily', 'weekly', 'monthly'].includes(s.frequency) ? s.frequency : null;
    if (!frequency) throw new BadRequestException('Choose how often to send the report');
    const recipients = [...new Set((Array.isArray(s.recipients) ? s.recipients : String(s.recipients || '').split(/[,;\s]+/))
      .map((x: any) => String(x).trim().toLowerCase()).filter(Boolean))] as string[];
    if (!recipients.length) throw new BadRequestException('Add at least one email address to send the report to');
    if (recipients.length > 10) throw new BadRequestException('At most 10 email addresses');
    const bad = recipients.find((x) => !EMAIL_RE.test(x));
    if (bad) throw new BadRequestException(`"${bad}" is not an email address`);
    const out = {
      enabled: true, frequency, recipients,
      hour: Math.min(23, Math.max(0, Math.round(Number(s.hour ?? 7)))),
      dayOfWeek: Math.min(6, Math.max(0, Math.round(Number(s.dayOfWeek ?? 1)))),
      dayOfMonth: Math.min(28, Math.max(1, Math.round(Number(s.dayOfMonth ?? 1)))),
      lastRunAt: existing?.lastRunAt, lastStatus: existing?.lastStatus,
    };
    return { ...out, nextRunAt: nextRunAt(out, new Date()) };
  }

  async createSaved(user: ReportUser, dto: any) {
    const name = String(dto?.name || '').trim();
    if (!name) throw new BadRequestException('Give the report a name');
    const v = validateConfig(dto?.config, user.role);
    if (!user.userId) throw new BadRequestException('Sign in again to save reports');
    return this.savedModel.create({
      schoolSlug: user.schoolSlug, name: name.slice(0, 120), description: String(dto?.description || '').slice(0, 500),
      dataset: v.ds.key, config: dto.config, shared: !!dto?.shared,
      ownerId: user.userId, ownerName: user.name, ownerScope: { role: user.role, campusId: user.campusId, tenantId: user.tenantId },
      schedule: this.cleanSchedule(dto?.schedule),
    });
  }

  async updateSaved(id: string, user: ReportUser, dto: any) {
    const r = await this.loadVisible(id, user);
    if (r.ownerId !== user.userId && !this.isAdmin(user.role)) throw new ForbiddenException('Only the person who made this report (or an admin) can change it');
    if (dto?.name !== undefined) { const n = String(dto.name).trim(); if (!n) throw new BadRequestException('Give the report a name'); r.name = n.slice(0, 120); }
    if (dto?.description !== undefined) r.description = String(dto.description).slice(0, 500);
    if (dto?.config !== undefined) { const v = validateConfig(dto.config, user.role); r.dataset = v.ds.key; r.config = dto.config; r.markModified('config'); }
    if (dto?.shared !== undefined) r.shared = !!dto.shared;
    if (dto?.schedule !== undefined) { r.schedule = this.cleanSchedule(dto.schedule, r.schedule) as any; r.markModified('schedule'); }
    // The owner re-saving refreshes the access scheduled runs use.
    if (r.ownerId === user.userId) { r.ownerScope = { role: user.role, campusId: user.campusId, tenantId: user.tenantId }; r.markModified('ownerScope'); }
    await r.save();
    return r;
  }

  async deleteSaved(id: string, user: ReportUser) {
    const r = await this.loadVisible(id, user);
    if (r.ownerId !== user.userId && !this.isAdmin(user.role)) throw new ForbiddenException('Only the person who made this report (or an admin) can delete it');
    await this.savedModel.deleteOne({ _id: r._id });
    return { deleted: true };
  }

  /** Runs a saved report with the *viewer's* own access. */
  async runSaved(id: string, user: ReportUser, limit = PREVIEW_LIMIT) {
    const r = await this.loadVisible(id, user);
    return { report: { _id: String(r._id), name: r.name }, result: await this.run(r.config as ReportConfig, user, limit) };
  }

  // ── Spreadsheet & schedule ────────────────────────────────────────────
  toWorkbook(name: string, res: ReportResult): Buffer {
    const header = res.columns.map((c) => c.label);
    const body = res.rows.map((row) => res.columns.map((c) => {
      const v = row[c.key];
      if (v === null || v === undefined) return '';
      if (c.type === 'date' && typeof v === 'string') return new Date(v);
      if (c.type === 'boolean') return v ? 'Yes' : 'No';
      return v;
    }));
    if (res.totals) body.push(res.columns.map((c, i) => (i === 0 ? 'Total' : res.totals![c.key] ?? '')));
    const ws = XLSX.utils.aoa_to_sheet([header, ...body], { cellDates: true });
    ws['!cols'] = header.map((h, i) => ({ wch: Math.min(40, Math.max(h.length, ...body.slice(0, 200).map((r) => String(r[i] ?? '').length)) + 2) }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, name.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31) || 'Report');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /** Emails every scheduled report that's due. Hourly; a run that's still going makes the next tick skip. */
  @Cron(CronExpression.EVERY_HOUR)
  async runDueSchedules(now = new Date()) {
    if (this.scheduleInFlight) return;
    this.scheduleInFlight = true;
    try {
      const due = await this.savedModel.find({ 'schedule.enabled': true, 'schedule.nextRunAt': { $lte: now } }).limit(100);
      for (const r of due) await this.sendScheduled(r, now);
    } catch (e: any) {
      this.logger.error(`runDueSchedules failed: ${e?.message}`);
    } finally {
      this.scheduleInFlight = false;
    }
  }

  async sendScheduled(r: SavedReportDocument, now = new Date()) {
    let status: string;
    try {
      if (!this.email) throw new Error('Email is not set up on the server');
      const user: ReportUser = { schoolSlug: r.schoolSlug, ...r.ownerScope };
      const res = await this.run(r.config as ReportConfig, user, EXPORT_LIMIT, now);
      const tenant: any = await this.tenantModel.findOne({ slug: r.schoolSlug }, { displayName: 1 }).lean();
      const school = tenant?.displayName || 'Eldermin';
      const local = new Date(now.getTime() + TZ_OFFSET_MIN * 60000);
      const stamp = `${local.getUTCDate()} ${MONTHS[local.getUTCMonth()]} ${local.getUTCFullYear()}`;
      const file = `${r.name.replace(/[^\w\- ]+/g, '').trim() || 'Report'} ${local.toISOString().slice(0, 10)}.xlsx`;
      const sent = await this.email.sendEmailWithAttachment({
        to: r.schedule.recipients!,
        subject: `${school}: ${r.name} (${stamp})`,
        html: `<p>Attached is <b>${escapeHtml(r.name)}</b> from ${escapeHtml(school)}, as of ${stamp}: ${res.total.toLocaleString()} ${res.grouped ? 'group' : 'record'}${res.total === 1 ? '' : 's'}${res.truncated ? ` (first ${EXPORT_LIMIT.toLocaleString()} included)` : ''}.</p><p style="color:#64748b;font-size:12px">Sent automatically by Eldermin. To change or stop this email, open Reports → My Reports.</p>`,
        attachment: { filename: file, content: this.toWorkbook(r.name, res), contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
      });
      status = sent.sent ? `Sent to ${r.schedule.recipients!.length} recipient(s)` : `Not sent: ${sent.error || 'email failed'}`;
    } catch (e: any) {
      status = `Failed: ${e?.response?.message || e?.message || e}`;
      this.logger.warn(`Scheduled report ${r._id} failed: ${status}`);
    }
    await this.savedModel.updateOne({ _id: r._id }, { $set: { 'schedule.lastRunAt': now, 'schedule.lastStatus': String(status).slice(0, 300), 'schedule.nextRunAt': nextRunAt(r.schedule, now) } });
    return status;
  }
}

function escapeHtml(s: string) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
