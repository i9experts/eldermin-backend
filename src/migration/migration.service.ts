import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ImportBatch, ImportBatchDocument, IMPORT_TYPES, ImportType } from './import-batch.schema';
import { StudentMatcher, MatchedStudent } from './student-matcher';
import { parseAmount, parseDate, parseMonth, parsePaymentMethod } from './migration-parse.util';
import { Student, StudentDocument } from '../students/schemas/student.schema';
import { Invoice, InvoiceDocument, Payment, PaymentDocument } from '../finance/schemas/finance.schema';
import { AcademicYear, Campus } from '../organization/schemas/organization.schema';
import { Staff, StaffDocument } from '../modules/hr/schemas/staff.schema';
import { Assessment, AssessmentDocument, MarkEntry, MarkEntryDocument } from '../assessments/schemas/assessment.schema';
import { computeMarkOutcome } from '../assessments/assessment.service';
import { FinanceService } from '../finance/finance.service';
import { HrService } from '../modules/hr/hr.service';
import { normalizePhone } from '../common/utils/phone.util';

/** Most rows one request may carry - the web client sends larger files in chunks. */
export const MAX_ROWS_PER_REQUEST = 500;

export type RowStatus = 'ok' | 'warning' | 'skip' | 'error';
export interface RowResult {
  index: number;
  status: RowStatus;
  messages: string[];
  label?: string;
  data?: any;
}

export interface ImportContext {
  schoolSlug: string;
  academicYear: string;
  userName: string;
  tenantId?: string;
}

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (d: Date) => `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const fmtMonth = (ym: string) => { const [y, m] = ym.split('-').map(Number); return `${MONTH_NAMES[m - 1]} ${y}`; };
const str = (v: any) => (v === null || v === undefined ? '' : String(v)).trim();
const round2 = (n: number) => Math.round(n * 100) / 100;

function finish(r: RowResult): RowResult {
  if (r.status === 'ok' && r.messages.length) r.status = 'warning';
  return r;
}

@Injectable()
export class MigrationService {
  constructor(
    @InjectModel(ImportBatch.name) private batchModel: Model<ImportBatchDocument>,
    @InjectModel(Student.name) private studentModel: Model<StudentDocument>,
    @InjectModel(Invoice.name) private invoiceModel: Model<InvoiceDocument>,
    @InjectModel(Payment.name) private paymentModel: Model<PaymentDocument>,
    @InjectModel(AcademicYear.name) private academicYearModel: Model<any>,
    @InjectModel(Campus.name) private campusModel: Model<any>,
    @InjectModel(Staff.name) private staffModel: Model<StaffDocument>,
    @InjectModel(Assessment.name) private assessmentModel: Model<AssessmentDocument>,
    @InjectModel(MarkEntry.name) private markModel: Model<MarkEntryDocument>,
    private finance: FinanceService,
    private hr: HrService,
  ) {}

  // ── Entry points ────────────────────────────────────────────────────────
  assertType(type: string): ImportType {
    if (!(IMPORT_TYPES as readonly string[]).includes(type)) throw new BadRequestException(`Unknown import type "${type}"`);
    return type as ImportType;
  }

  private assertRows(rows: any) {
    if (!Array.isArray(rows) || rows.length === 0) throw new BadRequestException('No rows to import');
    if (rows.length > MAX_ROWS_PER_REQUEST) throw new BadRequestException(`Send at most ${MAX_ROWS_PER_REQUEST} rows per request`);
  }

  /** Validates rows and says what would happen to each - saves nothing. */
  async preview(type: string, ctx: ImportContext, rows: any[], options: any = {}) {
    this.assertRows(rows);
    const results = await this.validate(this.assertType(type), ctx, rows, options);
    return { rows: results.map(({ data: _d, ...r }) => r), summary: this.summarise(results) };
  }

  /**
   * Imports the valid rows (re-validated here - the preview is never
   * trusted). The first chunk of a file creates the batch; later chunks
   * pass its batchId and are added to it.
   */
  async commit(type: string, ctx: ImportContext, rows: any[], options: any = {}, batchId?: string, fileName?: string) {
    const t = this.assertType(type);
    this.assertRows(rows);
    let batch: ImportBatchDocument | null;
    if (batchId) {
      batch = await this.batchModel.findOne({ _id: batchId, schoolSlug: ctx.schoolSlug });
      if (!batch) throw new NotFoundException('Import batch not found');
      if (batch.type !== t || batch.status !== 'committed') throw new BadRequestException('This import batch can no longer be added to');
      options = batch.options || {};
    } else {
      batch = await this.batchModel.create({ schoolSlug: ctx.schoolSlug, type: t, fileName: str(fileName).slice(0, 200), options, createdBy: ctx.userName });
    }
    const results = await this.validate(t, ctx, rows, options);
    const good = results.filter((r) => r.status === 'ok' || r.status === 'warning');
    let outcome: { created: number; failed: RowResult[]; amount?: number; notes?: string[] } = { created: 0, failed: [] };
    if (good.length) {
      if (t === 'opening_dues') outcome = await this.commitOpeningDues(ctx, batch, good, options);
      else if (t === 'fee_history') outcome = await this.commitFeeHistory(ctx, batch, good);
      else if (t === 'staff') outcome = await this.commitStaff(ctx, batch, good);
      else if (t === 'guardians') outcome = await this.commitGuardians(batch, good);
      else outcome = await this.commitMarks(ctx, batch, good, options);
    }
    const skipped = results.filter((r) => r.status === 'skip').length;
    const failed = results.filter((r) => r.status === 'error').length + outcome.failed.length;
    await this.batchModel.updateOne({ _id: batch._id }, {
      $inc: { created: outcome.created, skipped, failed, totalAmount: outcome.amount || 0 },
      ...(outcome.notes?.length ? { $push: { notes: { $each: outcome.notes } } } : {}),
    });
    const merged = results.map((r) => outcome.failed.find((f) => f.index === r.index) ?? r);
    return {
      batchId: String(batch._id),
      created: outcome.created,
      skipped,
      failed,
      notes: outcome.notes || [],
      rows: merged.filter((r) => r.status === 'error' || r.status === 'skip').map(({ data: _d, ...r }) => r),
    };
  }

  async listBatches(schoolSlug: string) {
    return this.batchModel.find({ schoolSlug }).sort({ createdAt: -1 }).limit(100).lean();
  }

  private summarise(results: RowResult[]) {
    const count = (s: RowStatus) => results.filter((r) => r.status === s).length;
    return { total: results.length, ok: count('ok'), warning: count('warning'), skip: count('skip'), error: count('error') };
  }

  private validate(t: ImportType, ctx: ImportContext, rows: any[], options: any): Promise<RowResult[]> {
    if (t === 'opening_dues') return this.validateOpeningDues(ctx, rows, options);
    if (t === 'fee_history') return this.validateFeeHistory(ctx, rows);
    if (t === 'staff') return this.validateStaff(ctx, rows);
    if (t === 'guardians') return this.validateGuardians(ctx, rows);
    return this.validateMarks(ctx, rows, options);
  }

  // ── Shared helpers ──────────────────────────────────────────────────────
  private async matcher(schoolSlug: string) {
    // Every student, not just active ones - old dues and marks often
    // belong to students who have since left.
    const students = await this.studentModel.find({ schoolSlug, isDeleted: { $ne: true } },
      { firstName: 1, lastName: 1, grNo: 1, admissionNumber: 1, studentId: 1, currentGrade: 1, currentSection: 1, campusId: 1, status: 1, currentRollNumber: 1 }).lean();
    return new StudentMatcher(students);
  }

  private matchStudent(m: StudentMatcher, row: any, r: RowResult): MatchedStudent | null {
    const res = m.match(row.student, row.studentName);
    if (!res.ok) { r.status = 'error'; r.messages.push(res.error); return null; }
    if (res.warning) r.messages.push(res.warning);
    if (res.student.status && res.student.status !== 'active') r.messages.push(`${res.student.name} is ${res.student.status.replace(/_/g, ' ')}, not active`);
    r.label = `${res.student.name}${res.student.grade ? ` · ${res.student.grade}${res.student.section ? ` ${res.student.section}` : ''}` : ''}`;
    return res.student;
  }

  /** Academic year a date falls in: the school's own year records, else an August-start guess. */
  private async academicYearResolver(schoolSlug: string, fallback: string) {
    const years = await this.academicYearModel.find({ schoolSlug }, { name: 1, startDate: 1, endDate: 1 }).lean();
    return (d: Date) => {
      const hit = years.find((y: any) => new Date(y.startDate) <= d && new Date(y.endDate) >= d);
      if (hit) return (hit as any).name as string;
      if (!years.length && fallback) {
        const [s] = fallback.split('-').map(Number);
        if (s) {
          const start = s, y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
          // Without year records, assume the current year's start month (August) for older dates.
          const sy = m >= 8 ? y : y - 1;
          return sy === start ? fallback : `${sy}-${String((sy + 1) % 100).padStart(2, '0')}`;
        }
      }
      const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1, sy = m >= 8 ? y : y - 1;
      return `${sy}-${String((sy + 1) % 100).padStart(2, '0')}`;
    };
  }

  private async campusNames(schoolSlug: string) {
    const campuses = await this.campusModel.find({ schoolSlug }, { name: 1 }).lean();
    return new Map(campuses.map((c: any) => [String(c._id), c.name as string]));
  }

  /** Reserves `n` sequence numbers on the batch for invoice/receipt numbering. */
  private async reserveSeq(batch: ImportBatchDocument, n: number): Promise<number> {
    const before = await this.batchModel.findOneAndUpdate({ _id: batch._id }, { $inc: { seq: n } }, { new: false }).lean();
    return ((before as any)?.seq || 0) + 1;
  }

  private batchCode(batch: ImportBatchDocument) {
    return String(batch._id).slice(-6).toUpperCase();
  }

  // ── Opening dues ────────────────────────────────────────────────────────
  /** As-of date for an opening-dues import (defaults to today). */
  private asOfDate(options: any): Date {
    const d = options?.asOfDate ? parseDate(options.asOfDate) : null;
    const now = new Date();
    return d ?? new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  }

  /**
   * The billing month an opening balance is filed under: the as-of month
   * when the balance is struck on its last day (31 Oct → Oct), otherwise
   * the month before (15 Nov → Oct). Keeps it out of the first month the
   * school bills in Eldermin, so it carries forward as arrears.
   */
  openingMonth(asOf: Date): string {
    const lastDay = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth() + 1, 0)).getUTCDate();
    const d = asOf.getUTCDate() === lastDay ? asOf : new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth() - 1, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  private async validateOpeningDues(ctx: ImportContext, rows: any[], options: any): Promise<RowResult[]> {
    const m = await this.matcher(ctx.schoolSlug);
    if (options?.asOfDate && !parseDate(options.asOfDate)) throw new BadRequestException('The "as of" date is not a valid date');
    const asOf = this.asOfDate(options);
    if (asOf.getTime() > Date.now() + 86400000) throw new BadRequestException('The "as of" date cannot be in the future');
    const results: RowResult[] = rows.map((_, i) => ({ index: i, status: 'ok', messages: [] }));
    const matched = rows.map((row, i) => this.matchStudent(m, row, results[i]));
    const ids = matched.filter(Boolean).map((s) => s!._id);
    const already = new Set((await this.invoiceModel.find(
      { schoolSlug: ctx.schoolSlug, studentId: { $in: ids }, migrationKind: 'opening_dues', isDeleted: { $ne: true } }, { studentId: 1 },
    ).lean()).map((i: any) => String(i.studentId)));
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      const r = results[i], s = matched[i];
      const amount = parseAmount(row.amount);
      if (amount === null) { r.status = 'error'; r.messages.push(str(row.amount) ? `Amount "${str(row.amount)}" is not a number` : 'Amount is blank'); }
      else if (amount === 0) { r.status = 'skip'; r.messages.push('Nothing owed (0)'); }
      if (s) {
        const key = String(s._id);
        if (already.has(key)) { r.status = 'skip'; r.messages.push('Opening dues were already imported for this student'); }
        else if (seen.has(key)) { r.status = 'error'; r.messages.push('This student appears more than once in the file. Add the amounts into one row'); }
        seen.add(key);
      }
      r.data = { student: s, amount, description: str(row.description).slice(0, 120) };
      finish(r);
    });
    return results;
  }

  private async commitOpeningDues(ctx: ImportContext, batch: ImportBatchDocument, rows: RowResult[], options: any) {
    const asOf = this.asOfDate(options);
    const month = this.openingMonth(asOf);
    const ayOf = await this.academicYearResolver(ctx.schoolSlug, ctx.academicYear);
    const academicYear = ayOf(asOf);
    const campuses = await this.campusNames(ctx.schoolSlug);
    let seq = await this.reserveSeq(batch, rows.length);
    const code = this.batchCode(batch);
    const docs = rows.map((r) => {
      const { student: s, amount, description } = r.data;
      return {
        invoiceNumber: `OB-${code}-${String(seq++).padStart(4, '0')}`,
        type: 'fee', studentId: s._id, studentName: s.name, grade: s.grade || '—', section: s.section || undefined,
        campus: campuses.get(String(s.campusId)) || undefined,
        campusId: s.campusId && Types.ObjectId.isValid(String(s.campusId)) ? new Types.ObjectId(String(s.campusId)) : null,
        month, academicYear,
        items: [{ description: description || `Opening balance brought forward (as of ${fmtDate(asOf)})`, amount, discount: 0, discountBreakdown: [], netAmount: amount, feeStructureId: null, feeHead: 'opening_balance' }],
        subtotal: amount, totalDiscount: 0, totalTax: 0, totalAmount: amount, paidAmount: 0, balanceDue: amount,
        status: 'sent', dueDate: asOf, notes: 'Imported from previous system', createdBy: ctx.userName,
        schoolSlug: ctx.schoolSlug, importBatchId: String(batch._id), migrationKind: 'opening_dues',
      };
    });
    const inserted = await this.invoiceModel.insertMany(docs, { ordered: false });
    const total = round2(inserted.reduce((a: number, i: any) => a + (i.totalAmount || 0), 0));
    const notes: string[] = [];
    // Opening receivables are recognised against owner's equity, not this
    // year's fee revenue - the fees were earned under the previous system.
    if (total > 0) {
      try {
        await this.finance.postJournalEntry(ctx.schoolSlug, {
          date: asOf, reference: `Import ${code}`,
          narration: `Opening fee dues brought forward from previous system (${inserted.length} students)`,
          sourceType: 'migration', sourceId: String(batch._id), postedBy: ctx.userName,
          lines: [{ accountCode: '1200', debit: total }, { accountCode: '3000', credit: total }],
        });
      } catch (e: any) {
        notes.push(`Dues were imported but not posted to the ledger: ${e?.message || e}`);
      }
    }
    return { created: inserted.length, failed: [], amount: total, notes };
  }

  // ── Past fee collections ────────────────────────────────────────────────
  private async validateFeeHistory(ctx: ImportContext, rows: any[]): Promise<RowResult[]> {
    const m = await this.matcher(ctx.schoolSlug);
    const results: RowResult[] = rows.map((_, i) => ({ index: i, status: 'ok', messages: [] }));
    const matched = rows.map((row, i) => this.matchStudent(m, row, results[i]));
    const ids = matched.filter(Boolean).map((s) => s!._id);
    const existing = new Set((await this.invoiceModel.find(
      { schoolSlug: ctx.schoolSlug, studentId: { $in: ids }, isDeleted: { $ne: true }, migrationKind: { $ne: 'opening_dues' } }, { studentId: 1, month: 1 },
    ).lean()).map((i: any) => `${i.studentId}|${i.month}`));
    const now = new Date();
    const thisMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      const r = results[i], s = matched[i];
      const err = (msg: string) => { r.status = 'error'; r.messages.push(msg); };
      const month = parseMonth(row.month);
      if (!month) err(str(row.month) ? `Month "${str(row.month)}" is not recognised (use e.g. 2026-03 or Mar 2026)` : 'Month is blank');
      else if (month > thisMonth) err(`${fmtMonth(month)} is in the future`);
      const paid = str(row.paid) ? parseAmount(row.paid) : 0;
      let billed = str(row.billed) ? parseAmount(row.billed) : null;
      if (paid === null) err(`Paid amount "${str(row.paid)}" is not a number`);
      if (billed === null && str(row.billed)) err(`Billed amount "${str(row.billed)}" is not a number`);
      if (billed === null && !str(row.billed)) billed = paid;
      if (billed !== null && paid !== null) {
        if (billed === 0 && paid === 0) { if (r.status !== 'error') { r.status = 'skip'; r.messages.push('Nothing billed or paid'); } }
        else if (paid > billed) err(`Paid (${paid}) is more than billed (${billed})`);
      }
      let paymentDate: Date | null = null;
      if (paid && paid > 0) {
        paymentDate = str(row.paymentDate) ? parseDate(row.paymentDate) : null;
        if (str(row.paymentDate) && !paymentDate) err(`Payment date "${str(row.paymentDate)}" is not a valid date`);
        else if (paymentDate && paymentDate.getTime() > now.getTime() + 86400000) err('Payment date is in the future');
        else if (!paymentDate && month) {
          paymentDate = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5) - 1, 10));
          r.messages.push(`No payment date, so 10 ${fmtMonth(month)} will be used`);
        }
      }
      let method = parsePaymentMethod(row.method);
      if (!method) { r.messages.push(`Payment method "${str(row.method)}" not recognised, so cash will be used`); method = 'cash'; }
      if (s && month) {
        const key = `${s._id}|${month}`;
        if (existing.has(key)) { if (r.status !== 'error') { r.status = 'skip'; r.messages.push(`Already has a challan for ${fmtMonth(month)}`); } }
        else if (seen.has(key)) err(`This student already has a row for ${fmtMonth(month)} in the file. Combine them into one row`);
        seen.add(key);
      }
      r.data = { student: s, month, billed, paid: paid || 0, paymentDate, method, receiptNo: str(row.receiptNo).slice(0, 60), description: str(row.description).slice(0, 120) };
      finish(r);
    });
    return results;
  }

  private async commitFeeHistory(ctx: ImportContext, batch: ImportBatchDocument, rows: RowResult[]) {
    const ayOf = await this.academicYearResolver(ctx.schoolSlug, ctx.academicYear);
    const campuses = await this.campusNames(ctx.schoolSlug);
    let seq = await this.reserveSeq(batch, rows.length);
    const code = this.batchCode(batch);
    const batchId = String(batch._id);
    const invoices = rows.map((r) => {
      const { student: s, month, billed, paid, description } = r.data;
      const [y, mo] = month.split('-').map(Number);
      const balance = round2(billed - paid);
      return {
        invoiceNumber: `MI-${code}-${String(seq++).padStart(4, '0')}`,
        type: 'fee', studentId: s._id, studentName: s.name, grade: s.grade || '—', section: s.section || undefined,
        campus: campuses.get(String(s.campusId)) || undefined,
        campusId: s.campusId && Types.ObjectId.isValid(String(s.campusId)) ? new Types.ObjectId(String(s.campusId)) : null,
        month, academicYear: ayOf(new Date(Date.UTC(y, mo - 1, 15))),
        items: [{ description: description || `Fee for ${fmtMonth(month)} (previous system)`, amount: billed, discount: 0, discountBreakdown: [], netAmount: billed, feeStructureId: null, feeHead: 'Imported Fee' }],
        subtotal: billed, totalDiscount: 0, totalTax: 0, totalAmount: billed, paidAmount: paid, balanceDue: balance,
        status: paid <= 0 ? 'sent' : balance <= 0 ? 'paid' : 'partial',
        dueDate: new Date(Date.UTC(y, mo - 1, 10)), notes: 'Imported from previous system', createdBy: ctx.userName,
        schoolSlug: ctx.schoolSlug, importBatchId: batchId, migrationKind: 'fee_history',
      };
    });
    const inserted: any[] = await this.invoiceModel.insertMany(invoices, { ordered: false });
    const byNumber = new Map(inserted.map((i) => [i.invoiceNumber, i]));
    const payments = rows.map((r, k) => ({ r, inv: byNumber.get(invoices[k].invoiceNumber) }))
      .filter(({ r, inv }) => inv && r.data.paid > 0)
      .map(({ r, inv }) => ({
        receiptNumber: inv.invoiceNumber.replace(/^MI-/, 'MR-'),
        invoiceId: inv._id, invoiceNumber: inv.invoiceNumber, studentId: inv.studentId, studentName: inv.studentName,
        amount: r.data.paid, paymentMethod: r.data.method, paymentDate: r.data.paymentDate,
        transactionId: r.data.receiptNo || undefined, collectedBy: 'Imported',
        notes: r.data.receiptNo ? `Previous system receipt ${r.data.receiptNo}` : 'Imported from previous system',
        schoolSlug: ctx.schoolSlug, importBatchId: batchId,
      }));
    if (payments.length) await this.paymentModel.insertMany(payments, { ordered: false });
    const collected = round2(payments.reduce((a, p) => a + p.amount, 0));
    // Historical challans and receipts are records only: they are not
    // posted to the ledger, so they never inflate this year's revenue or
    // cash. Unpaid balances carry onto the next challan as arrears.
    return { created: inserted.length, failed: [], amount: collected };
  }

  // ── Staff ───────────────────────────────────────────────────────────────
  private async validateStaff(ctx: ImportContext, rows: any[]): Promise<RowResult[]> {
    if (!ctx.tenantId) throw new BadRequestException('Your login has no organisation attached - sign in again and retry');
    const tenantId = Types.ObjectId.isValid(ctx.tenantId) ? new Types.ObjectId(ctx.tenantId) : ctx.tenantId;
    const existing = await this.staffModel.find({ tenantId } as any, { email: 1, employeeId: 1 }).lean();
    const emails = new Set(existing.map((s: any) => str(s.email).toLowerCase()).filter(Boolean));
    const empIds = new Set(existing.map((s: any) => str(s.employeeId).toLowerCase()).filter(Boolean));
    const campuses = await this.campusModel.find({ schoolSlug: ctx.schoolSlug }, { name: 1 }).lean();
    const campusByName = new Map(campuses.map((c: any) => [str(c.name).toLowerCase(), c]));
    const seenEmail = new Set<string>(), seenEmp = new Set<string>();
    return rows.map((row, i) => {
      const r: RowResult = { index: i, status: 'ok', messages: [] };
      const err = (msg: string) => { r.status = 'error'; r.messages.push(msg); };
      let firstName = str(row.firstName), lastName = str(row.lastName);
      if (!firstName && str(row.fullName)) {
        const parts = str(row.fullName).split(/\s+/);
        lastName = parts.length > 1 ? parts.pop()! : '';
        firstName = parts.join(' ');
      }
      if (!firstName) err('Name is blank');
      if (!lastName) { lastName = '-'; }
      r.label = `${firstName} ${lastName === '-' ? '' : lastName}`.trim();
      const email = str(row.email).toLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) err(`Email "${email}" is not valid`);
      else if (email && emails.has(email)) { if (r.status !== 'error') { r.status = 'skip'; r.messages.push(`A staff member with ${email} already exists`); } }
      else if (email && seenEmail.has(email)) err(`${email} appears more than once in the file`);
      if (email) seenEmail.add(email);
      const employeeId = str(row.employeeId);
      if (employeeId) {
        const k = employeeId.toLowerCase();
        if (empIds.has(k)) { if (r.status !== 'error') { r.status = 'skip'; r.messages.push(`Employee ID ${employeeId} already exists`); } }
        else if (seenEmp.has(k)) err(`Employee ID ${employeeId} appears more than once in the file`);
        seenEmp.add(k);
      }
      const g = str(row.gender).toLowerCase();
      const gender = !g ? undefined : /^(m|male|man|boy)$/.test(g) ? 'male' : /^(f|female|woman|girl)$/.test(g) ? 'female' : null;
      if (gender === null) { r.messages.push(`Gender "${str(row.gender)}" not recognised, so it was left blank`); }
      const dateOf = (field: string, label: string) => {
        if (!str(row[field])) return undefined;
        const d = parseDate(row[field]);
        if (!d) r.messages.push(`${label} "${str(row[field])}" is not a valid date, so it was left blank`);
        return d ?? undefined;
      };
      const dateOfBirth = dateOf('dateOfBirth', 'Date of birth');
      const dateOfJoining = dateOf('dateOfJoining', 'Joining date');
      let salary: number | undefined;
      if (str(row.salary)) {
        const s = parseAmount(row.salary);
        if (s === null) r.messages.push(`Salary "${str(row.salary)}" is not a number, so it was left blank`); else salary = s;
      }
      const et = str(row.employmentType).toLowerCase().replace(/[\s-]+/g, '_');
      const employmentType = !et ? undefined
        : /^(full_?time|permanent|regular)$/.test(et) ? 'full_time'
          : /^part_?time$/.test(et) ? 'part_time'
            : /contract/.test(et) ? 'contract' : /visit/.test(et) ? 'visiting' : /intern/.test(et) ? 'intern'
              : /substitute/.test(et) ? 'substitute' : /volunt/.test(et) ? 'volunteer' : null;
      if (employmentType === null) r.messages.push(`Employment type "${str(row.employmentType)}" not recognised, so full time will be used`);
      let campusId: any, campus: string | undefined;
      if (str(row.campus)) {
        const c = campusByName.get(str(row.campus).toLowerCase());
        if (c) { campusId = c._id; campus = c.name; } else { campus = str(row.campus); r.messages.push(`No campus named "${campus}" - saved as text only`); }
      }
      const cnic = str(row.cnic);
      r.data = {
        firstName, lastName, email: email || undefined, phone: str(row.phone) || undefined,
        employeeId: employeeId || undefined, gender: gender || undefined, dateOfBirth, dateOfJoining,
        fatherName: str(row.fatherName) || undefined, designation: str(row.designation) || undefined,
        department: str(row.department) || undefined, employmentType: employmentType || 'full_time',
        ...(salary !== undefined ? { salary } : {}), campusId, campus,
        ...(cnic ? { identityDocs: { nationalId: { no: cnic } } } : {}),
        status: 'active',
      };
      return finish(r);
    });
  }

  private async commitStaff(ctx: ImportContext, batch: ImportBatchDocument, rows: RowResult[]) {
    let created = 0;
    const failed: RowResult[] = [];
    // One at a time: createStaff assigns the next EMP-### number from the
    // highest existing one, so creating in parallel would hand out duplicates.
    for (const r of rows) {
      try {
        await this.hr.createStaff(ctx.tenantId!, { ...r.data, importBatchId: String(batch._id) }, ctx.schoolSlug);
        created++;
      } catch (e: any) {
        failed.push({ ...r, status: 'error', messages: [...r.messages, e?.response?.message || e?.message || 'Could not create this staff member'] });
      }
    }
    return { created, failed };
  }

  // ── Guardians ───────────────────────────────────────────────────────────
  private async validateGuardians(ctx: ImportContext, rows: any[]): Promise<RowResult[]> {
    const m = await this.matcher(ctx.schoolSlug);
    const results: RowResult[] = rows.map((_, i) => ({ index: i, status: 'ok', messages: [] }));
    const matched = rows.map((row, i) => this.matchStudent(m, row, results[i]));
    const ids = matched.filter(Boolean).map((s) => s!._id);
    const docs = await this.studentModel.find({ _id: { $in: ids }, schoolSlug: ctx.schoolSlug }, { guardians: 1 }).lean();
    const existing = new Map(docs.map((d: any) => [String(d._id), (d.guardians || []) as any[]]));
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      const r = results[i], s = matched[i];
      const name = str(row.guardianName);
      if (!name) { r.status = 'error'; r.messages.push('Guardian name is blank'); }
      const rel = str(row.relation).toLowerCase();
      const relation = /^(father|abbu|abu|dad|baba|f)$/.test(rel) ? 'father'
        : /^(mother|ammi|amma|mom|maa|m)$/.test(rel) ? 'mother' : 'guardian';
      if (rel && relation === 'guardian' && rel !== 'guardian') r.messages.push(`Relation "${str(row.relation)}" saved as Guardian`);
      const phone = str(row.phone) ? normalizePhone(str(row.phone)) : '';
      if (str(row.phone) && !phone) r.messages.push(`Phone "${str(row.phone)}" could not be read, so it was left blank`);
      const email = str(row.email).toLowerCase();
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) r.messages.push(`Email "${email}" is not valid, so it was left blank`);
      if (s && name) {
        const list = existing.get(String(s._id)) || [];
        const dup = list.find((g: any) => (phone && normalizePhone(g.phone) === phone) || (str(g.name).toLowerCase() === name.toLowerCase() && (g.relation || 'guardian') === relation));
        const key = `${s._id}|${phone || name.toLowerCase()}`;
        if (dup && r.status !== 'error') { r.status = 'skip'; r.messages.push(`${dup.name} is already a guardian of this student`); }
        else if (seen.has(key)) { r.status = 'error'; r.messages.push('Same guardian listed twice for this student'); }
        seen.add(key);
      }
      const primary = /^(y|yes|true|1|primary)$/i.test(str(row.isPrimary));
      r.data = {
        student: s,
        guardian: {
          name, relation, phone: phone || undefined, email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : undefined,
          cnic: str(row.cnic) || undefined, occupation: str(row.occupation) || undefined, isPrimary: primary, isEmergencyContact: true,
        },
      };
      finish(r);
    });
    return results;
  }

  private async commitGuardians(batch: ImportBatchDocument, rows: RowResult[]) {
    const batchId = String(batch._id);
    let created = 0;
    const failed: RowResult[] = [];
    for (const r of rows) {
      const { student, guardian } = r.data;
      try {
        const doc: any = await this.studentModel.findById(student._id, { guardians: 1 }).lean();
        const hasPrimary = (doc?.guardians || []).some((g: any) => g.isPrimary);
        const g = { ...guardian, isPrimary: guardian.isPrimary || !hasPrimary, importBatchId: batchId };
        if (g.isPrimary && hasPrimary) await this.studentModel.updateOne({ _id: student._id }, { $set: { 'guardians.$[].isPrimary': false } });
        await this.studentModel.updateOne({ _id: student._id }, { $push: { guardians: g } });
        created++;
      } catch (e: any) {
        failed.push({ ...r, status: 'error', messages: [...r.messages, e?.message || 'Could not add this guardian'] });
      }
    }
    return { created, failed };
  }

  // ── Marks ───────────────────────────────────────────────────────────────
  private async loadAssessment(schoolSlug: string, options: any) {
    if (!options?.assessmentId || !Types.ObjectId.isValid(String(options.assessmentId))) throw new BadRequestException('Choose the exam to import marks into');
    const a: any = await this.assessmentModel.findOne({ _id: options.assessmentId, schoolSlug }).lean();
    if (!a) throw new NotFoundException('Exam not found');
    if (a.status === 'cancelled') throw new BadRequestException('This exam is cancelled');
    return a;
  }

  private async validateMarks(ctx: ImportContext, rows: any[], options: any): Promise<RowResult[]> {
    const a = await this.loadAssessment(ctx.schoolSlug, options);
    const subjects: any[] = a.subjects || [];
    const m = await this.matcher(ctx.schoolSlug);
    const results: RowResult[] = rows.map((_, i) => ({ index: i, status: 'ok', messages: [] }));
    const matched = rows.map((row, i) => this.matchStudent(m, row, results[i]));
    const ids = matched.filter(Boolean).map((s) => s!._id);
    const existing = new Set((await this.markModel.find({ assessmentId: a._id, studentId: { $in: ids } }, { studentId: 1, subject: 1 }).lean())
      .map((x: any) => `${x.studentId}|${x.subject}`));
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      const r = results[i], s = matched[i];
      const entries: any[] = [];
      if (s) {
        if (seen.has(String(s._id))) { r.status = 'error'; r.messages.push('This student appears more than once in the file'); }
        seen.add(String(s._id));
        if (s.grade && a.grade && s.grade.toLowerCase() !== String(a.grade).toLowerCase()) r.messages.push(`Student is in ${s.grade}, this exam is for ${a.grade}`);
      }
      const marks = row.marks && typeof row.marks === 'object' ? row.marks : {};
      for (const sub of subjects) {
        const raw = str(marks[sub.subject]);
        if (!raw) continue;
        const low = raw.toLowerCase();
        let entry: any;
        if (/^(a|ab|abs|absent|-a-)$/.test(low)) entry = { isAbsent: true };
        else if (/^(ex|exempt|exempted|e)$/.test(low)) entry = { isExempt: true };
        else {
          const n = Number(raw.replace(/,/g, ''));
          if (!isFinite(n) || n < 0) { r.messages.push(`${sub.subject}: "${raw}" is not a mark`); continue; }
          if (n > sub.totalMarks) { r.messages.push(`${sub.subject}: ${n} is more than the total of ${sub.totalMarks}`); continue; }
          entry = { obtainedMarks: n };
        }
        if (s && existing.has(`${s._id}|${sub.subject}`)) { r.messages.push(`${sub.subject}: already has a mark, left unchanged`); continue; }
        entries.push({ subject: sub.subject, totalMarks: sub.totalMarks, passingMarks: sub.passingMarks || 0, ...entry });
      }
      if (r.status !== 'error' && entries.length === 0) {
        const bad = r.messages.some((msg) => /is not a mark|more than the total/.test(msg));
        r.status = bad ? 'error' : 'skip';
        if (!r.messages.length) r.messages.push('No marks in this row');
      }
      r.data = { student: s, entries };
      finish(r);
    });
    return results;
  }

  private async commitMarks(ctx: ImportContext, batch: ImportBatchDocument, rows: RowResult[], options: any) {
    const a = await this.loadAssessment(ctx.schoolSlug, options);
    const students = await this.studentModel.find({ _id: { $in: rows.map((r) => r.data.student._id) } }, { currentRollNumber: 1 }).lean();
    const roll = new Map(students.map((s: any) => [String(s._id), s.currentRollNumber]));
    const docs = rows.flatMap((r) => r.data.entries.map((e: any) => ({
      assessmentId: a._id, assessmentTitle: a.title, studentId: r.data.student._id, studentName: r.data.student.name,
      rollNumber: str(roll.get(String(r.data.student._id))) || '-', grade: r.data.student.grade || a.grade, section: r.data.student.section || undefined,
      subject: e.subject, totalMarks: e.totalMarks, passingMarks: e.passingMarks,
      obtainedMarks: e.obtainedMarks ?? null, isAbsent: !!e.isAbsent, isExempt: !!e.isExempt,
      ...computeMarkOutcome(e.obtainedMarks, e.isAbsent, e.isExempt, e.totalMarks, e.passingMarks),
      enteredBy: ctx.userName, remarks: 'Imported', schoolSlug: ctx.schoolSlug, academicYear: a.academicYear,
      importBatchId: String(batch._id),
    })));
    let created = 0;
    const notes: string[] = [];
    try {
      const res = await this.markModel.insertMany(docs, { ordered: false });
      created = res.length;
    } catch (e: any) {
      // A mark entered by a teacher between preview and commit hits the
      // unique (exam, student, subject) index - keep the rest.
      created = e?.insertedDocs?.length ?? e?.result?.insertedCount ?? 0;
      notes.push(`${docs.length - created} marks were entered by someone else meanwhile and were left as they were`);
    }
    if (a.status === 'result_published' || a.resultPublished) notes.push('Results for this exam were already published - regenerate its report cards to include these marks');
    return { created, failed: [], notes };
  }

  // ── Undo ────────────────────────────────────────────────────────────────
  async undo(batchId: string, ctx: ImportContext) {
    const batch = await this.batchModel.findOne({ _id: batchId, schoolSlug: ctx.schoolSlug });
    if (!batch) throw new NotFoundException('Import batch not found');
    if (batch.status === 'undone') throw new BadRequestException('This import was already undone');
    const id = String(batch._id);
    let removed = 0;
    const notes: string[] = [];

    if (batch.type === 'opening_dues' || batch.type === 'fee_history') {
      const invoices = await this.invoiceModel.find({ schoolSlug: ctx.schoolSlug, importBatchId: id }, { _id: 1, rolledForwardInto: 1, invoiceNumber: 1 }).lean();
      const invIds = invoices.map((i: any) => i._id);
      const laterPayments = await this.paymentModel.countDocuments({ schoolSlug: ctx.schoolSlug, invoiceId: { $in: invIds }, importBatchId: { $ne: id } });
      if (laterPayments) throw new BadRequestException(`${laterPayments} payment(s) have been collected in Eldermin against these imported dues. Reverse those payments first.`);
      const carried = invoices.filter((i: any) => i.rolledForwardInto).length;
      if (carried) throw new BadRequestException(`${carried} imported balance(s) were already carried onto a newer challan as arrears. Delete those newer challans first, then undo.`);
      await this.paymentModel.deleteMany({ schoolSlug: ctx.schoolSlug, importBatchId: id });
      removed = (await this.invoiceModel.deleteMany({ schoolSlug: ctx.schoolSlug, importBatchId: id })).deletedCount || 0;
      if (batch.type === 'opening_dues') {
        try { await this.finance.reverseLedgerForSource(ctx.schoolSlug, 'migration', id, `Undo import ${this.batchCode(batch)}`, ctx.userName); }
        catch (e: any) { notes.push(`Ledger entry could not be reversed: ${e?.message || e}`); }
      }
    } else if (batch.type === 'staff') {
      const withLogin = await this.staffModel.countDocuments({ importBatchId: id, userId: { $ne: null } } as any);
      removed = (await this.staffModel.deleteMany({ importBatchId: id, $or: [{ userId: null }, { userId: { $exists: false } }] } as any)).deletedCount || 0;
      if (withLogin) notes.push(`${withLogin} staff member(s) already have a login and were kept. Remove them from HR if needed.`);
    } else if (batch.type === 'guardians') {
      const res = await this.studentModel.updateMany({ schoolSlug: ctx.schoolSlug, 'guardians.importBatchId': id }, { $pull: { guardians: { importBatchId: id } } } as any);
      removed = res.modifiedCount || 0;
    } else {
      removed = (await this.markModel.deleteMany({ schoolSlug: ctx.schoolSlug, importBatchId: id })).deletedCount || 0;
      notes.push('If report cards were generated after this import, regenerate them.');
    }
    await this.batchModel.updateOne({ _id: batch._id }, { $set: { status: 'undone', undoneAt: new Date(), undoneBy: ctx.userName }, $push: { notes: { $each: notes } } });
    return { removed, notes };
  }
}
