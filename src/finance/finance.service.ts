import { Injectable, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  ChartOfAccount, COADocument,
  FeeStructure, FeeStructureDocument,
  Invoice, InvoiceDocument,
  Payment, PaymentDocument,
  Expense, ExpenseDocument,
  Budget, BudgetDocument,
  BankAccount, BankAccountDocument,
  DiscountProgram, DiscountProgramDocument,
  FeeAssignment, FeeAssignmentDocument,
  StudentFeeAssignment, StudentFeeAssignmentDocument,
} from './schemas/finance.schema';
import { findConflictingAssignments, feeHeadsOverlap } from './fee-assignment.util';
import { pickApplicableFeeStructures, structuresAreComplementary } from './fee-structure-match.util';
import { buildAdjustmentLine, recomputeInvoiceTotals } from './invoice-adjustment.util';
import { reverseJournalLines, isReversible } from './ledger-reversal.util';
import { canResyncInvoiceDiscount, discountActuallyChanged } from './discount-resync.util';
import { studentFullName } from '../common/utils/student-name.util';
import { sameGrade, sameSection } from '../common/utils/class-match.util';
import {
  FiscalYear, FiscalYearDocument,
  AccountingPeriod, AccountingPeriodDocument,
  CostCenter, CostCenterDocument,
  PaymentTerm, PaymentTermDocument,
  JournalEntry, JournalEntryDocument,
  OpeningBalance, OpeningBalanceDocument,
} from './schemas/ledger.schema';
import {
  AccountingDimension, AccountingDimensionDocument,
  DimensionValue, DimensionValueDocument,
} from './schemas/dimension.schema';
import { TermsTemplate, TermsTemplateDocument } from './schemas/terms-template.schema';
import { PaymentGatewayConfig, PaymentGatewayConfigDocument } from './schemas/payment-gateway.schema';
import {
  Vendor, VendorDocument,
  VendorBill, VendorBillDocument,
  VendorPayment, VendorPaymentDocument,
} from './schemas/vendor.schema';
import {
  TaxTemplate, TaxTemplateDocument,
  ItemTaxTemplate, ItemTaxTemplateDocument,
  TaxRule, TaxRuleDocument,
  WithholdingTaxCategory, WithholdingTaxCategoryDocument,
} from './schemas/tax.schema';
import {
  Currency, CurrencyDocument,
  ExchangeRate, ExchangeRateDocument,
} from './schemas/currency.schema';
import {
  BankStatementLine, BankStatementLineDocument,
  BankReconciliation, BankReconciliationDocument,
} from './schemas/bank-reconciliation.schema';
import { PaymentVoucher, PaymentVoucherDocument } from './schemas/voucher.schema';
import {
  SalesCommissionRule, SalesCommissionRuleDocument,
  CommissionAssignment, CommissionAssignmentDocument,
} from './schemas/commission.schema';
import { Student, StudentDocument } from '../students/schemas/student.schema';
import { Family, FamilyDocument } from '../families/schemas/family.schema';
import { Campus, CampusDocument, Grade, GradeDocument, Department, DepartmentDocument } from '../organization/schemas/organization.schema';
import { resolveCampusScope, ScopedUser } from '../auth/scope.util';
import { StudentTransport, StudentTransportDocument, HostelAllocation, HostelAllocationDocument } from '../campus/campus.schema';
import { buildCampusCharges, billingMonthRange, campusChargeTotal, CampusChargeLine } from './campus-charges.util';

const paged = (page = 1, limit = 20) => ({ skip: (page - 1) * limit, limit });

// Accounts every auto-posting rule needs to exist — including a Suspense
// account so a posting never silently fails just because a school hasn't
// finished mapping every category to a GL account yet.
const SUSPENSE_ACCOUNT_CODE = '9999';

// Phase 5 — multi-currency: single account absorbing realized FX rate
// movement between a foreign-currency document's booked rate and the rate
// in effect at settlement. Convention (see recordPayment/recordVendorPayment):
// modeled as type 'expense' — a DEBIT to this account records a realized
// loss (increases the expense balance), a CREDIT records a realized gain
// (decreases it, i.e. a negative expense). Shared by both the AR side
// (fee payments) and the AP side (vendor payments).
const FX_GAIN_LOSS_ACCOUNT_CODE = '7000';

// Phase 8 — year-end closing: net income/loss for the fiscal year lands
// here (see closeFiscalYear / computeYearEndClosingLines).
const RETAINED_EARNINGS_ACCOUNT_CODE = '3100';

@Injectable()
export class FinanceService {
  constructor(
    @InjectModel(ChartOfAccount.name) private coaModel: Model<COADocument>,
    @InjectModel(FeeStructure.name) private feeStructModel: Model<FeeStructureDocument>,
    @InjectModel(Invoice.name) private invoiceModel: Model<InvoiceDocument>,
    @InjectModel(Payment.name) private paymentModel: Model<PaymentDocument>,
    @InjectModel(Expense.name) private expenseModel: Model<ExpenseDocument>,
    @InjectModel(Budget.name) private budgetModel: Model<BudgetDocument>,
    @InjectModel(BankAccount.name) private bankModel: Model<BankAccountDocument>,
    @InjectModel(DiscountProgram.name) private discountProgramModel: Model<DiscountProgramDocument>,
    @InjectModel(FeeAssignment.name) private feeAssignmentModel: Model<FeeAssignmentDocument>,
    @InjectModel(StudentFeeAssignment.name) private studentFeeAssignmentModel: Model<StudentFeeAssignmentDocument>,
    @InjectModel(FiscalYear.name) private fiscalYearModel: Model<FiscalYearDocument>,
    @InjectModel(AccountingPeriod.name) private periodModel: Model<AccountingPeriodDocument>,
    @InjectModel(CostCenter.name) private costCenterModel: Model<CostCenterDocument>,
    @InjectModel(PaymentTerm.name) private paymentTermModel: Model<PaymentTermDocument>,
    @InjectModel(JournalEntry.name) private journalModel: Model<JournalEntryDocument>,
    @InjectModel(Vendor.name) private vendorModel: Model<VendorDocument>,
    @InjectModel(VendorBill.name) private vendorBillModel: Model<VendorBillDocument>,
    @InjectModel(VendorPayment.name) private vendorPaymentModel: Model<VendorPaymentDocument>,
    @InjectModel(TaxTemplate.name) private taxTemplateModel: Model<TaxTemplateDocument>,
    @InjectModel(ItemTaxTemplate.name) private itemTaxTemplateModel: Model<ItemTaxTemplateDocument>,
    @InjectModel(TaxRule.name) private taxRuleModel: Model<TaxRuleDocument>,
    @InjectModel(WithholdingTaxCategory.name) private withholdingCategoryModel: Model<WithholdingTaxCategoryDocument>,
    @InjectModel(Currency.name) private currencyModel: Model<CurrencyDocument>,
    @InjectModel(ExchangeRate.name) private exchangeRateModel: Model<ExchangeRateDocument>,
    @InjectModel(BankStatementLine.name) private statementLineModel: Model<BankStatementLineDocument>,
    @InjectModel(BankReconciliation.name) private reconciliationModel: Model<BankReconciliationDocument>,
    @InjectModel(SalesCommissionRule.name) private commissionRuleModel: Model<SalesCommissionRuleDocument>,
    @InjectModel(CommissionAssignment.name) private commissionAssignmentModel: Model<CommissionAssignmentDocument>,
    @InjectModel(Student.name) private studentModel: Model<StudentDocument>,
    @InjectModel(Family.name) private familyModel: Model<FamilyDocument>,
    @InjectModel(Campus.name) private campusModel: Model<CampusDocument>,
    @InjectModel(Department.name) private departmentModel: Model<DepartmentDocument>,
    @InjectModel(Grade.name) private gradeModel: Model<GradeDocument>,
    @InjectModel(OpeningBalance.name) private openingBalanceModel: Model<OpeningBalanceDocument>,
    @InjectModel(AccountingDimension.name) private dimensionModel: Model<AccountingDimensionDocument>,
    @InjectModel(DimensionValue.name) private dimensionValueModel: Model<DimensionValueDocument>,
    @InjectModel(TermsTemplate.name) private termsTemplateModel: Model<TermsTemplateDocument>,
    @InjectModel(PaymentGatewayConfig.name) private paymentGatewayConfigModel: Model<PaymentGatewayConfigDocument>,
    @InjectModel(PaymentVoucher.name) private voucherModel: Model<PaymentVoucherDocument>,
    // Optional and last so existing positional test constructions keep
    // compiling - transport/hostel billing is simply skipped without them.
    @Optional() @InjectModel(StudentTransport.name) private studentTransportModel?: Model<StudentTransportDocument>,
    @Optional() @InjectModel(HostelAllocation.name) private hostelAllocationModel?: Model<HostelAllocationDocument>,
  ) {}

  /**
   * Transport and hostel lines for each student in a billing month, from
   * their bus-route and hostel-bed allocations (see campus-charges.util.ts).
   */
  async loadCampusCharges(schoolSlug: string, studentIds: any[], month: string): Promise<Map<string, CampusChargeLine[]>> {
    const range = billingMonthRange(month);
    if (!range || studentIds.length === 0) return new Map();
    const ids = studentIds.map((id) => { try { return new Types.ObjectId(String(id)); } catch { return null; } }).filter(Boolean);
    const [transport, hostel] = await Promise.all([
      this.studentTransportModel
        ? this.studentTransportModel.find({
          schoolSlug, studentId: { $in: ids },
          $and: [
            { $or: [{ startDate: { $lte: range.end } }, { startDate: null }] },
            { $or: [{ isActive: true }, { endDate: { $gte: range.start } }] },
          ],
        }, { studentId: 1, routeName: 1, serviceType: 1, monthlyFee: 1, isActive: 1, startDate: 1, endDate: 1 }).lean()
        : Promise.resolve([]),
      this.hostelAllocationModel
        ? this.hostelAllocationModel.find({
          schoolSlug, studentId: { $in: ids },
          checkInDate: { $lte: range.end },
          $or: [{ status: { $ne: 'checked_out' } }, { checkOutDate: { $gte: range.start } }],
        }, { studentId: 1, blockName: 1, roomNumber: 1, monthlyFee: 1, status: 1, checkInDate: 1, checkOutDate: 1 }).lean()
        : Promise.resolve([]),
    ]);
    return buildCampusCharges(month, transport as any[], hostel as any[]);
  }

  // ── Dashboard ───────────────────────────────────────────
  async getDashboard(schoolSlug: string, academicYear?: string) {
    const base: any = { schoolSlug };
    if (academicYear) base.academicYear = academicYear;

    const monthStart = new Date(new Date().setDate(1));
    const monthEnd = new Date(new Date(monthStart).setMonth(monthStart.getMonth() + 1));

    // Payment has no academicYear of its own (every payment is tied to an
    // invoice via a required invoiceId, and inherits the year from there).
    // Without this join, switching the dashboard's academic-year filter
    // changed the invoiced/outstanding figures but left "Total Collected"
    // as an all-time, all-years sum - for any school with more than one
    // year of history the Fee Collection Rate (collected/invoiced) could
    // silently exceed 100% or otherwise stop meaning anything. Skipped
    // entirely when no year is selected, since there's nothing to join for.
    const academicYearJoinStages: any[] = academicYear
      ? [
          { $lookup: { from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'invoice' } },
          { $unwind: '$invoice' },
          { $match: { 'invoice.academicYear': academicYear } },
        ]
      : [];

    const [
      totalInvoiced, totalCollected, totalOutstanding,
      collectedThisMonth, expensesThisMonth, totalExpenses,
      overdueCount, pendingExpenses,
      invoicesByStatus, recentPayments, expenseByCategory,
      bankBalances,
    ] = await Promise.all([
      // Excludes cancelled/waived the same way the rest of this file does
      // (e.g. resolveRollForward, generateInvoices below) - without it, a
      // cancelled invoice or one a parent was waived out of still counted
      // as real invoiced revenue, inflating the headline figure (and, with
      // it, the Fee Collection Rate shown on the main Home dashboard).
      // Drafts are excluded too - an invoice nobody has sent to a parent
      // yet isn't revenue.
      this.invoiceModel.aggregate([
        { $match: { ...base, isDeleted: { $ne: true }, status: { $nin: ['draft', 'cancelled', 'waived'] } } },
        { $group: { _id: null, total: { $sum: '$totalAmount' } } },
      ]),
      this.paymentModel.aggregate([
        { $match: { schoolSlug, isRefunded: { $ne: true } } },
        ...academicYearJoinStages,
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      // rolledForwardInto excluded - that invoice's balance is already
      // carried forward as an "Arrears" line onto a later invoice (see
      // generateInvoices), whose own balanceDue already includes it, so
      // summing both here double-counted the same outstanding debt.
      this.invoiceModel.aggregate([
        { $match: { ...base, status: { $in: ['sent','partial','overdue'] }, isDeleted: { $ne: true }, rolledForwardInto: null } },
        { $group: { _id: null, total: { $sum: '$balanceDue' } } },
      ]),
      this.paymentModel.aggregate([
        { $match: { schoolSlug, paymentDate: { $gte: monthStart, $lt: monthEnd }, isRefunded: { $ne: true } } },
        ...academicYearJoinStages,
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      this.expenseModel.aggregate([
        { $match: { ...base, date: { $gte: monthStart, $lt: monthEnd }, status: 'paid' } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      this.expenseModel.aggregate([
        { $match: { ...base, status: { $in: ['paid', 'approved'] } } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      this.invoiceModel.countDocuments({ ...base, status: 'overdue', isDeleted: { $ne: true } }),
      this.expenseModel.aggregate([
        { $match: { ...base, status: 'submitted' } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      this.invoiceModel.aggregate([
        { $match: { ...base, isDeleted: { $ne: true } } },
        { $group: { _id: '$status', count: { $sum: 1 }, total: { $sum: '$totalAmount' } } },
      ]),
      this.paymentModel.find({ schoolSlug }).sort({ paymentDate: -1 }).limit(5)
        .select('receiptNumber studentName amount paymentDate paymentMethod'),
      this.expenseModel.aggregate([
        { $match: { ...base, status: 'paid' } },
        { $group: { _id: '$category', total: { $sum: '$amount' } } },
        { $sort: { total: -1 } },
        { $limit: 8 },
      ]),
      this.bankModel.find({ schoolSlug, isActive: true })
        .select('bankName accountTitle currentBalance isPrimary'),
    ]);

    // Month-wise generated / collected / defaulters, keyed off the invoice's
    // own billing `month` (e.g. "2025-02") rather than createdAt, so a fee
    // generated for February still shows under February even if it was
    // actually raised/paid late. rolledForwardInto excluded for the same
    // double-counting reason as totalOutstanding above. Defaulters counts
    // distinct STUDENTS (not invoices) still overdue for that billing month.
    const [monthlyInvoices, monthlyDefaulters] = await Promise.all([
      this.invoiceModel.aggregate([
        { $match: { ...base, isDeleted: { $ne: true }, rolledForwardInto: null } },
        { $group: { _id: '$month', generated: { $sum: '$totalAmount' }, collected: { $sum: '$paidAmount' } } },
        { $sort: { _id: -1 } },
        { $limit: 12 },
      ]),
      this.invoiceModel.aggregate([
        { $match: { ...base, isDeleted: { $ne: true }, rolledForwardInto: null, status: 'overdue' } },
        { $group: { _id: '$month', defaulterStudents: { $addToSet: '$studentId' } } },
        { $project: { _id: 1, defaulters: { $size: '$defaulterStudents' } } },
      ]),
    ]);
    const defaulterByMonth = new Map(monthlyDefaulters.map((d: any) => [d._id, d.defaulters]));
    const monthlyTrend = monthlyInvoices
      .map((m: any) => ({
        month: m._id,
        generated: m.generated || 0,
        collected: m.collected || 0,
        defaulters: defaulterByMonth.get(m._id) || 0,
      }))
      .sort((a, b) => a.month.localeCompare(b.month));

    return {
      summary: {
        totalInvoiced: totalInvoiced[0]?.total || 0,
        totalCollected: totalCollected[0]?.total || 0,
        totalOutstanding: totalOutstanding[0]?.total || 0,
        collectedThisMonth: collectedThisMonth[0]?.total || 0,
        expensesThisMonth: expensesThisMonth[0]?.total || 0,
        totalExpenses: totalExpenses[0]?.total || 0,
        overdueCount,
        totalPendingExpenses: pendingExpenses[0]?.total || 0,
        pendingExpensesCount: pendingExpenses[0]?.count || 0,
      },
      invoicesByStatus,
      recentPayments,
      expenseByCategory,
      bankBalances,
      monthlyTrend,
    };
  }

  // ── COA ─────────────────────────────────────────────────
  async getCOA(schoolSlug: string, type?: string) {
    const filter: any = { schoolSlug };
    if (type) filter.type = type;
    return this.coaModel.find(filter).sort({ code: 1 });
  }

  // Both create/update translate Mongoose's raw errors (validation failures,
  // duplicate-key on the schoolSlug+code unique index) into clean,
  // client-facing 400s instead of letting them bubble up as an opaque
  // 500 "Internal server error" — the exact bug reported against the
  // Chart of Accounts "Add Account" form (an invalid `type` value was
  // silently causing a raw validation exception with no useful message).
  async createCOA(data: any) {
    try {
      if (data.parentCode) {
        if (data.parentCode === data.code) {
          throw new BadRequestException('An account cannot be its own parent.');
        }
        const parentExists = await this.coaModel.exists({ schoolSlug: data.schoolSlug, code: data.parentCode });
        if (!parentExists) {
          throw new BadRequestException(`Parent account "${data.parentCode}" does not exist.`);
        }
      }
      const acc = new this.coaModel(data);
      return await acc.save();
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      throw this.translateCOAError(err, data.code);
    }
  }

  // Walks the parentCode chain starting at `startCode` to see whether it
  // ever leads back to `code` — used to reject a parentCode assignment that
  // would create a circular hierarchy (e.g. A's parent is B, and someone
  // tries to set B's parent to A). Caps the walk at the total account count
  // as a defensive bound against any pre-existing bad data forming a loop.
  private async wouldCreateCycle(schoolSlug: string, code: string, startParentCode: string): Promise<boolean> {
    let current: string | undefined = startParentCode;
    const accounts = await this.coaModel.find({ schoolSlug }, { code: 1, parentCode: 1 }).lean();
    const byCode = new Map<string, string | undefined>(accounts.map((a: any) => [a.code, a.parentCode]));
    let guard = accounts.length + 1;
    while (current && guard-- > 0) {
      if (current === code) return true;
      current = byCode.get(current);
    }
    return false;
  }

  // Renaming an account's `code` is dangerous here because `code` (not the
  // Mongo _id) is the foreign key used everywhere else in this module —
  // every JournalLine.accountCode, every other account's parentCode, and
  // several hardcoded system codes (SUSPENSE_ACCOUNT_CODE, '1200' for AR,
  // etc. — see the mapXToAccount helpers). Silently allowing a rename would
  // orphan historical ledger lines and could break automatic postings. So:
  // block renaming a system account's code outright, block renaming any
  // code that already has posted journal lines against it, and otherwise
  // cascade the rename onto any other account's parentCode that pointed at
  // the old code, so the tree stays consistent.
  async updateCOA(id: string, schoolSlug: string, data: any) {
    try {
      const existing = await this.coaModel.findOne({ _id: id, schoolSlug });
      if (!existing) throw new NotFoundException('Account not found');

      // `currentBalance` is a derived, ledger-maintained figure (see postToLedger
      // below) — it must never be settable from the Add/Edit Account form, even
      // though the form's payload shape overlaps with create. Without this guard,
      // editing an account's name/description silently zeroes or overwrites its
      // live running balance. `schoolSlug` is likewise never client-editable.
      const { currentBalance: _ignoredBalance, schoolSlug: _ignoredSlug, ...safeData } = data;
      data = safeData;

      if (data.parentCode && data.parentCode !== existing.parentCode) {
        if (data.parentCode === existing.code) {
          throw new BadRequestException('An account cannot be its own parent.');
        }
        const parentExists = await this.coaModel.exists({ schoolSlug, code: data.parentCode });
        if (!parentExists) {
          throw new BadRequestException(`Parent account "${data.parentCode}" does not exist.`);
        }
        const cycle = await this.wouldCreateCycle(schoolSlug, existing.code, data.parentCode);
        if (cycle) {
          throw new BadRequestException(`Setting parent to "${data.parentCode}" would create a circular hierarchy.`);
        }
      }

      const newCode = data.code;
      const isRenaming = newCode && newCode !== existing.code;
      if (isRenaming) {
        if (existing.isSystem) {
          throw new BadRequestException(
            `"${existing.code}" is a system account used by automatic postings and can't be renamed. Update the name/description instead, or deactivate it and create a new account.`,
          );
        }
        const hasPostings = await this.journalModel.exists({
          schoolSlug, status: 'posted', 'lines.accountCode': existing.code,
        });
        if (hasPostings) {
          throw new BadRequestException(
            `Account "${existing.code}" already has posted journal entries — renaming its code would break the ledger trail. Deactivate it and create a new account instead.`,
          );
        }
      }

      const acc = await this.coaModel.findOneAndUpdate(
        { _id: id, schoolSlug },
        { $set: data },
        { new: true, runValidators: true, context: 'query' },
      );
      if (!acc) throw new NotFoundException('Account not found');

      if (isRenaming) {
        await this.coaModel.updateMany(
          { schoolSlug, parentCode: existing.code },
          { $set: { parentCode: newCode } },
        );
      }

      return acc;
    } catch (err: any) {
      if (err instanceof NotFoundException || err instanceof BadRequestException) throw err;
      throw this.translateCOAError(err, data.code);
    }
  }

  private translateCOAError(err: any, code?: string): Error {
    if (err.code === 11000) {
      return new BadRequestException(`Account code "${code || ''}" already exists — choose a different code.`);
    }
    if (err.name === 'ValidationError') {
      const firstIssue = Object.values(err.errors || {})[0] as any;
      return new BadRequestException(firstIssue?.message || 'Invalid account data.');
    }
    if (err.name === 'CastError') {
      return new BadRequestException('Invalid account reference or field value.');
    }
    return err;
  }

  async deleteCOA(id: string, schoolSlug: string) {
    const acc = await this.coaModel.findOne({ _id: id, schoolSlug });
    if (!acc) throw new NotFoundException('Account not found');
    if (acc.isSystem) throw new BadRequestException('System accounts cannot be deleted');
    // Deactivating a parent while its children stay active would orphan them
    // in the UI's hierarchy view and in any report that walks parentCode —
    // require the children to be reassigned or deactivated first.
    const activeChildren = await this.coaModel.countDocuments({
      schoolSlug, parentCode: acc.code, isActive: { $ne: false },
    });
    if (activeChildren > 0) {
      throw new BadRequestException(
        `"${acc.code}" has ${activeChildren} active sub-account(s). Reassign or deactivate them first.`,
      );
    }
    acc.isActive = false;
    return acc.save();
  }

  async seedDefaultCOA(schoolSlug: string) {
    const defaults = [
      { code: '1000', name: 'Cash & Cash Equivalents', type: 'asset', subType: 'current_asset' },
      { code: '1100', name: 'Bank Accounts', type: 'asset', subType: 'current_asset' },
      { code: '1200', name: 'Accounts Receivable (Fee)', type: 'asset', subType: 'current_asset' },
      { code: '1500', name: 'Fixed Assets', type: 'asset', subType: 'fixed_asset' },
      { code: '1300', name: 'Employee Advances', type: 'asset', subType: 'current_asset' },
      { code: '2000', name: 'Accounts Payable', type: 'liability', subType: 'current_liability' },
      { code: '2100', name: 'Salaries Payable', type: 'liability', subType: 'current_liability' },
      { code: '2200', name: 'Tax Payable', type: 'liability', subType: 'current_liability' },
      { code: '2300', name: 'Provident Fund Payable', type: 'liability', subType: 'current_liability' },
      // Phase 3 — tax engine accounts. Kept distinct from the generic 2200
      // "Tax Payable" seeded in Phase 1 so sales tax, input tax, and
      // withholding tax each have their own trackable ledger account.
      { code: '2400', name: 'Sales Tax Payable', type: 'liability', subType: 'current_liability' },
      { code: '1400', name: 'Input Tax / Purchase Tax Receivable', type: 'asset', subType: 'current_asset' },
      { code: '2500', name: 'Withholding Tax Payable', type: 'liability', subType: 'current_liability' },
      { code: '3000', name: "Owner's Equity", type: 'equity', subType: 'equity' },
      // Phase 8 — year-end closing posts net income/loss here. Distinct
      // from 3000 "Owner's Equity" per the build plan.
      { code: '3100', name: 'Retained Earnings', type: 'equity', subType: 'equity' },
      { code: '4000', name: 'Tuition Fee Revenue', type: 'revenue', subType: 'operating_revenue' },
      { code: '4100', name: 'Admission Fee Revenue', type: 'revenue', subType: 'operating_revenue' },
      { code: '4200', name: 'Transport Fee Revenue', type: 'revenue', subType: 'operating_revenue' },
      { code: '5000', name: 'Salaries & Wages', type: 'expense', subType: 'operating_expense' },
      // Itemized default GL mapping for the canonical payroll components
      // seeded by HrService.DEFAULT_SALARY_COMPONENTS (HRA/Transport/
      // Medical) - see PAY-03. Distinct from the lump 5000 "Salaries &
      // Wages" (still used for Basic Salary) so each earning component
      // posts to its own expense line instead of one undifferentiated
      // total.
      { code: '5010', name: 'Housing Allowance Expense', type: 'expense', subType: 'operating_expense' },
      { code: '5020', name: 'Transport Allowance Expense', type: 'expense', subType: 'operating_expense' },
      { code: '5030', name: 'Medical Allowance Expense', type: 'expense', subType: 'operating_expense' },
      { code: '5100', name: 'Utilities', type: 'expense', subType: 'operating_expense' },
      { code: '5200', name: 'Maintenance & Repairs', type: 'expense', subType: 'operating_expense' },
      { code: '5300', name: 'Academic Supplies', type: 'expense', subType: 'operating_expense' },
      { code: '5400', name: 'Marketing & Advertising', type: 'expense', subType: 'operating_expense' },
      { code: '5500', name: 'Employee Reimbursements', type: 'expense', subType: 'operating_expense' },
      { code: '5600', name: 'Other Operating Expenses', type: 'expense', subType: 'operating_expense' },
      // Phase 5 — multi-currency. See FX_GAIN_LOSS_ACCOUNT_CODE above for
      // the debit/credit convention.
      { code: '7000', name: 'Realized Exchange Gain/Loss', type: 'expense', subType: 'other_expense' },
      { code: '9999', name: 'Suspense / Unmapped', type: 'liability', subType: 'current_liability' },
    ];
    const ops = defaults.map(d => ({
      updateOne: {
        filter: { code: d.code, schoolSlug },
        update: { $setOnInsert: { ...d, schoolSlug, isSystem: true, isActive: true, currentBalance: 0, openingBalance: 0 } },
        upsert: true,
      },
    }));
    await this.coaModel.bulkWrite(ops);

    // Phase 5 — base-currency assumption: every school has always operated
    // implicitly in PKR. Seeding the COA is the first setup step almost
    // every school runs, so this is where we make that assumption explicit
    // and persistent (upsert-only — never overwrites a base currency a
    // school has already configured via setBaseCurrency).
    await this.currencyModel.updateOne(
      { schoolSlug, code: 'PKR' },
      { $setOnInsert: { schoolSlug, code: 'PKR', name: 'Pakistani Rupee', symbol: '₨', decimalPlaces: 2, isBaseCurrency: true, isActive: true } },
      { upsert: true },
    );

    return this.coaModel.find({ schoolSlug }).sort({ code: 1 });
  }

  // Eldermin Partner Network — Commission & Billing Engine (Phase 2).
  // These are NOT a school's own chart of accounts — they're Eldermin's
  // internal ledger for what it owes/is owed on the partner program, so
  // they're seeded under the reserved platform schoolSlug the Resellers
  // module posts to (see resellers.service.ts PLATFORM_SCHOOL_SLUG), never
  // mixed into seedDefaultCOA's per-school defaults above. Same upsert-only
  // ($setOnInsert) idempotency as seedDefaultCOA.
  async seedCommissionAccounts(schoolSlug: string) {
    const defaults = [
      { code: '2600', name: 'Partner Commission Payable', type: 'liability', subType: 'current_liability' },
      { code: '5700', name: 'Partner Commission Expense', type: 'expense', subType: 'operating_expense' },
      { code: '1600', name: 'Reseller Wholesale Receivable', type: 'asset', subType: 'current_asset' },
      { code: '4300', name: 'Wholesale Partner Revenue', type: 'revenue', subType: 'operating_revenue' },
    ];
    const ops = defaults.map(d => ({
      updateOne: {
        filter: { code: d.code, schoolSlug },
        update: { $setOnInsert: { ...d, schoolSlug, isSystem: true, isActive: true, currentBalance: 0, openingBalance: 0 } },
        upsert: true,
      },
    }));
    await this.coaModel.bulkWrite(ops);
    return this.coaModel.find({ schoolSlug, code: { $in: defaults.map(d => d.code) } });
  }

  // CSV bulk import for the Chart of Accounts. Validates every row up front
  // (including cross-row parentCode cycles, since a CSV can introduce a loop
  // that no single-row check would catch) before writing anything, then
  // upserts by `code`: existing accounts are updated (name/description/type/
  // subType/parentCode/isActive) without ever touching currentBalance, and
  // new accounts are created. Returns a per-row result so the UI can show
  // exactly which rows succeeded, which were updates vs creates, and why any
  // row failed.
  async bulkImportCOA(schoolSlug: string, rows: any[]) {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new BadRequestException('No rows to import.');
    }

    const existing = await this.coaModel.find({ schoolSlug }).lean();
    const parentByCode = new Map<string, string | undefined>(
      existing.map((a: any) => [a.code, a.parentCode]),
    );
    for (const r of rows) {
      if (r && r.code) parentByCode.set(r.code, r.parentCode || undefined);
    }
    const chainHasCycle = (code: string): boolean => {
      let current = parentByCode.get(code);
      let guard = parentByCode.size + 1;
      while (current && guard-- > 0) {
        if (current === code) return true;
        current = parentByCode.get(current);
      }
      return false;
    };

    const validTypes = ['asset', 'liability', 'equity', 'revenue', 'expense'];
    const results: Array<{ row: number; code?: string; status: 'created' | 'updated' | 'error'; message?: string }> = [];

    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i] || {};
      const code = String(raw.code || '').trim();
      const name = String(raw.name || '').trim();
      const type = String(raw.type || '').trim().toLowerCase();
      const parentCode = raw.parentCode ? String(raw.parentCode).trim() : undefined;

      try {
        if (!code || !name) {
          throw new Error('Both "code" and "name" are required.');
        }
        if (!validTypes.includes(type)) {
          throw new Error(`"type" must be one of: ${validTypes.join(', ')}.`);
        }
        if (parentCode === code) {
          throw new Error('An account cannot be its own parent.');
        }
        if (parentCode && !parentByCode.has(parentCode)) {
          throw new Error(`Parent account "${parentCode}" does not exist (not found in this file or the existing chart).`);
        }
        if (parentCode && chainHasCycle(code)) {
          throw new Error(`Parent "${parentCode}" would create a circular hierarchy for "${code}".`);
        }

        const existingAcc = await this.coaModel.findOne({ schoolSlug, code });
        const payload: any = {
          name,
          type,
          schoolSlug,
        };
        if (raw.description !== undefined) payload.description = String(raw.description);
        if (raw.subType) payload.subType = String(raw.subType).trim();
        if (parentCode !== undefined) payload.parentCode = parentCode;
        if (raw.isActive !== undefined) {
          payload.isActive = raw.isActive === false || raw.isActive === 'false' || raw.isActive === '0' ? false : true;
        }

        if (existingAcc) {
          // Never let a bulk import change a system account's type, and never
          // touch currentBalance — same rule as the single-row edit path.
          if (existingAcc.isSystem) delete payload.type;
          await this.coaModel.updateOne({ _id: existingAcc._id }, { $set: payload });
          results.push({ row: i + 1, code, status: 'updated' });
        } else {
          payload.code = code;
          if (raw.openingBalance !== undefined && !isNaN(Number(raw.openingBalance))) {
            payload.openingBalance = Number(raw.openingBalance);
            payload.currentBalance = Number(raw.openingBalance);
          }
          await this.coaModel.create(payload);
          results.push({ row: i + 1, code, status: 'created' });
        }
      } catch (err: any) {
        results.push({ row: i + 1, code: code || undefined, status: 'error', message: err?.message || 'Import failed.' });
      }
    }

    return {
      total: rows.length,
      created: results.filter(r => r.status === 'created').length,
      updated: results.filter(r => r.status === 'updated').length,
      failed: results.filter(r => r.status === 'error').length,
      results,
    };
  }

  // ============================================================
  // MULTI-CURRENCY (Phase 5) — optional, additive currency dimension.
  // Every school still operates implicitly in PKR unless it explicitly
  // sets up currencies and rates; nothing here ever throws, so a school
  // that never touches these features sees zero behavior change. See
  // claude/finance-module-odoo-standard-build-plan.md.
  // ============================================================

  // ── Currencies ───────────────────────────────────────────
  async getCurrencies(schoolSlug: string) {
    return this.currencyModel.find({ schoolSlug }).sort({ isBaseCurrency: -1, code: 1 });
  }

  async createCurrency(data: any) {
    return this.currencyModel.create(data);
  }

  // Exactly one Currency per school should be the base currency — unset
  // every other one first, then set the target, so there's never a moment
  // (or a failure path) where two currencies are simultaneously flagged.
  async setBaseCurrency(id: string, schoolSlug: string) {
    const target = await this.currencyModel.findOne({ _id: id, schoolSlug });
    if (!target) throw new NotFoundException('Currency not found');
    await this.currencyModel.updateMany({ schoolSlug, _id: { $ne: id } }, { $set: { isBaseCurrency: false } });
    target.isBaseCurrency = true;
    target.isActive = true;
    await target.save();
    return target;
  }

  // Falls back to PKR if a school hasn't configured a base currency yet
  // (e.g. hasn't run Seed Default COA / Seed Common Currencies) — never
  // throws, since every downstream FX calculation depends on this resolving.
  private async getBaseCurrencyCode(schoolSlug: string): Promise<string> {
    try {
      const base = await this.currencyModel.findOne({ schoolSlug, isBaseCurrency: true });
      return base?.code || 'PKR';
    } catch {
      return 'PKR';
    }
  }

  // Upserts PKR (as base) + five common foreign currencies (inactive by
  // default — a school activates the ones it actually needs), mirroring
  // the seed-button convention used for Cost Centers / Payment Terms.
  async seedCommonCurrencies(schoolSlug: string) {
    const defaults = [
      { code: 'PKR', name: 'Pakistani Rupee', symbol: '₨', decimalPlaces: 2, isBaseCurrency: true, isActive: true },
      { code: 'USD', name: 'US Dollar', symbol: '$', decimalPlaces: 2, isBaseCurrency: false, isActive: false },
      { code: 'GBP', name: 'British Pound', symbol: '£', decimalPlaces: 2, isBaseCurrency: false, isActive: false },
      { code: 'EUR', name: 'Euro', symbol: '€', decimalPlaces: 2, isBaseCurrency: false, isActive: false },
      { code: 'SAR', name: 'Saudi Riyal', symbol: 'SAR', decimalPlaces: 2, isBaseCurrency: false, isActive: false },
      { code: 'AED', name: 'UAE Dirham', symbol: 'AED', decimalPlaces: 2, isBaseCurrency: false, isActive: false },
    ];
    const ops = defaults.map(d => ({
      updateOne: {
        filter: { schoolSlug, code: d.code },
        update: { $setOnInsert: { ...d, schoolSlug } },
        upsert: true,
      },
    }));
    await this.currencyModel.bulkWrite(ops);
    return this.currencyModel.find({ schoolSlug }).sort({ isBaseCurrency: -1, code: 1 });
  }

  // ── Exchange Rates ───────────────────────────────────────
  async getExchangeRates(schoolSlug: string, fromCurrency?: string) {
    const filter: any = { schoolSlug };
    if (fromCurrency) filter.fromCurrency = fromCurrency;
    return this.exchangeRateModel.find(filter).sort({ rateDate: -1, createdAt: -1 }).limit(200);
  }

  async createExchangeRate(data: any) {
    return this.exchangeRateModel.create({ ...data, rateDate: new Date(data.rateDate || Date.now()) });
  }

  // Looks up the most recent ExchangeRate with rateDate <= date (ties
  // broken by createdAt, i.e. a same-day correction wins). Degrades
  // gracefully to rate 1.0 — never throws — if fromCurrency is the base
  // currency itself or no rate has been recorded yet, so a transaction
  // never gets blocked just because a rate is missing.
  private async getRateOn(schoolSlug: string, fromCurrency: string, date: Date): Promise<number> {
    try {
      if (!fromCurrency) return 1;
      const base = await this.getBaseCurrencyCode(schoolSlug);
      if (fromCurrency === base) return 1;
      const rate = await this.exchangeRateModel
        .findOne({ schoolSlug, fromCurrency, rateDate: { $lte: date } })
        .sort({ rateDate: -1, createdAt: -1 });
      return rate ? rate.rate : 1;
    } catch {
      return 1;
    }
  }

  // Shared by the AR (recordPayment) and AP (recordVendorPayment) realized
  // FX postings: given a foreign amount settled, the rate it was originally
  // booked at, and the rate in effect at settlement, returns the base-
  // currency value at each rate and the difference between them.
  // fxDifference > 0 means the foreign currency strengthened against the
  // base currency since booking (settlement is worth MORE base currency);
  // fxDifference < 0 means it weakened. Callers interpret the sign
  // differently depending on whether they're settling a receivable (a
  // positive difference is a gain) or a payable (a positive difference is
  // a loss) — see recordPayment / recordVendorPayment.
  private computeFxDifference(foreignAmount: number, originalRate: number, newRate: number) {
    const baseAtOriginalRate = Math.round(foreignAmount * (originalRate || 1) * 100) / 100;
    const baseAtNewRate = Math.round(foreignAmount * (newRate || 1) * 100) / 100;
    const fxDifference = Math.round((baseAtNewRate - baseAtOriginalRate) * 100) / 100;
    return { baseAtOriginalRate, baseAtNewRate, fxDifference };
  }

  // Month/year-end procedure: for every still-open (unpaid/partial)
  // foreign-currency invoice or vendor bill, revalue the outstanding
  // balance at today's (or `asOf`'s) rate vs the rate it was booked at, and
  // report the unrealized gain/loss per document. Nothing here posts to
  // the ledger — this is a reporting-only exposure snapshot, standard
  // practice for anyone holding open foreign-currency receivables/payables.
  async getUnrealizedFxExposure(schoolSlug: string, asOf?: string) {
    const asOfDate = asOf ? new Date(asOf) : new Date();
    const baseCurrency = await this.getBaseCurrencyCode(schoolSlug);

    const [openInvoices, openBills] = await Promise.all([
      this.invoiceModel.find({
        schoolSlug, isDeleted: { $ne: true }, balanceDue: { $gt: 0 },
        currencyCode: { $exists: true, $ne: null },
      }).lean(),
      this.vendorBillModel.find({
        schoolSlug, balanceDue: { $gt: 0 },
        currencyCode: { $exists: true, $ne: null },
      }).lean(),
    ]);

    const rows: any[] = [];
    let totalUnrealized = 0;

    for (const inv of openInvoices as any[]) {
      if (!inv.currencyCode || inv.currencyCode === baseCurrency) continue;
      const bookedRate = inv.exchangeRate || 1;
      const currentRate = await this.getRateOn(schoolSlug, inv.currencyCode, asOfDate);
      const bookedBase = Math.round(inv.balanceDue * bookedRate * 100) / 100;
      const currentBase = Math.round(inv.balanceDue * currentRate * 100) / 100;
      // Receivable: worth MORE base currency now = a gain.
      const unrealizedGainLoss = Math.round((currentBase - bookedBase) * 100) / 100;
      rows.push({
        type: 'receivable', documentNo: inv.invoiceNumber, partnerName: inv.studentName,
        currencyCode: inv.currencyCode, foreignBalance: inv.balanceDue,
        bookedRate, currentRate, bookedBase, currentBase, unrealizedGainLoss,
      });
      totalUnrealized += unrealizedGainLoss;
    }

    for (const bill of openBills as any[]) {
      if (!bill.currencyCode || bill.currencyCode === baseCurrency) continue;
      const bookedRate = bill.exchangeRate || 1;
      const currentRate = await this.getRateOn(schoolSlug, bill.currencyCode, asOfDate);
      const bookedBase = Math.round(bill.balanceDue * bookedRate * 100) / 100;
      const currentBase = Math.round(bill.balanceDue * currentRate * 100) / 100;
      // Payable: owing LESS base currency now = a gain (opposite of AR).
      const unrealizedGainLoss = Math.round((bookedBase - currentBase) * 100) / 100;
      rows.push({
        type: 'payable', documentNo: bill.billNo, partnerName: bill.vendorName,
        currencyCode: bill.currencyCode, foreignBalance: bill.balanceDue,
        bookedRate, currentRate, bookedBase, currentBase, unrealizedGainLoss,
      });
      totalUnrealized += unrealizedGainLoss;
    }

    rows.sort((a, b) => a.unrealizedGainLoss - b.unrealizedGainLoss);
    return { asOf: asOfDate, baseCurrency, rows, totalUnrealized: Math.round(totalUnrealized * 100) / 100 };
  }

  // ============================================================
  // LEDGER FOUNDATION — Fiscal Years, Periods, Cost Centers,
  // Payment Terms, and the double-entry Journal Entry engine.
  // Everything below is what actually closes the "nothing posts to the
  // Chart of Accounts" gap. See the Odoo-standard finance build plan doc.
  // ============================================================

  // ── Fiscal Years ─────────────────────────────────────────
  async getFiscalYears(schoolSlug: string) {
    return this.fiscalYearModel.find({ schoolSlug }).sort({ startDate: -1 });
  }

  async createFiscalYear(data: any) {
    return this.fiscalYearModel.create(data);
  }

  // ── Opening Balances (Phase 8) ────────────────────────────
  // Per-fiscal-year opening balance, one row per (account, fiscal year) —
  // see schemas/ledger.schema.ts OpeningBalance for why this is a proper
  // collection rather than reusing the flat ChartOfAccount.openingBalance
  // field. Upserted so re-setting the same account/year corrects it
  // rather than duplicating.
  async setOpeningBalance(schoolSlug: string, accountCode: string, fiscalYearId: string, amount: number, postedBy?: string) {
    const account = await this.coaModel.findOne({ schoolSlug, code: accountCode });
    if (!account) throw new NotFoundException(`Account ${accountCode} not found`);
    const fy = await this.fiscalYearModel.findOne({ _id: fiscalYearId, schoolSlug });
    if (!fy) throw new NotFoundException('Fiscal year not found');
    return this.openingBalanceModel.findOneAndUpdate(
      { schoolSlug, accountCode, fiscalYearId },
      { $set: { amount: Math.round((amount || 0) * 100) / 100, accountName: account.name, postedBy } },
      { new: true, upsert: true },
    );
  }

  async getOpeningBalances(schoolSlug: string, fiscalYearId?: string) {
    const filter: any = { schoolSlug };
    if (fiscalYearId) filter.fiscalYearId = fiscalYearId;
    return this.openingBalanceModel.find(filter).sort({ accountCode: 1 });
  }

  // Phase 8 — computes the closing journal-entry lines for a fiscal year:
  // Debit every Revenue account for its full-year net-credit balance
  // (zeroing it), Credit every Expense account for its full-year
  // net-debit balance (zeroing it), and route the difference (profit or
  // loss) to Retained Earnings. Returns [] when the year had zero
  // ledger activity — nothing to close.
  //
  // Worked example (see also the Phase 8 close-out report): Tuition
  // Revenue (4000) has a full-year credit balance of 1,000,000; Salaries
  // (5000) 600,000 debit; Utilities (5100) 150,000 debit. Net income =
  // 1,000,000 - 750,000 = 250,000 (profit). Lines:
  //   Debit  4000  1,000,000
  //   Credit 5000    600,000
  //   Credit 5100    150,000
  //   Credit 3100 (Retained Earnings) 250,000
  // Total debit = 1,000,000; total credit = 600,000+150,000+250,000 =
  // 1,000,000 — balances exactly, for both a profit and a loss year
  // (in a loss year Retained Earnings is instead debited for the loss,
  // and total debit = totalRevenue + loss = totalExpense = total credit).
  private async computeYearEndClosingLines(schoolSlug: string, fy: any) {
    const accounts = await this.coaModel.find({ schoolSlug, isActive: true, type: { $in: ['revenue', 'expense'] } }).lean();
    const agg = await this.journalModel.aggregate([
      { $match: { schoolSlug, status: 'posted', date: { $gte: fy.startDate, $lte: fy.endDate } } },
      { $unwind: '$lines' },
      { $match: { 'lines.accountCode': { $in: accounts.map((a: any) => a.code) } } },
      { $group: { _id: '$lines.accountCode', debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } },
    ]);
    const byCode = new Map(agg.map((a: any) => [a._id, a]));

    const lines: { accountCode: string; debit?: number; credit?: number }[] = [];
    let totalRevenue = 0;
    let totalExpense = 0;
    for (const a of accounts as any[]) {
      const totals = byCode.get(a.code) || { debit: 0, credit: 0 };
      if (a.type === 'revenue') {
        const netCredit = Math.round((totals.credit - totals.debit) * 100) / 100;
        if (netCredit !== 0) {
          lines.push({ accountCode: a.code, debit: netCredit > 0 ? netCredit : undefined, credit: netCredit < 0 ? -netCredit : undefined });
          totalRevenue += netCredit;
        }
      } else {
        const netDebit = Math.round((totals.debit - totals.credit) * 100) / 100;
        if (netDebit !== 0) {
          lines.push({ accountCode: a.code, credit: netDebit > 0 ? netDebit : undefined, debit: netDebit < 0 ? -netDebit : undefined });
          totalExpense += netDebit;
        }
      }
    }

    if (lines.length === 0) return { lines: [], netIncome: 0 };

    const netIncome = Math.round((totalRevenue - totalExpense) * 100) / 100;
    if (netIncome > 0) {
      lines.push({ accountCode: RETAINED_EARNINGS_ACCOUNT_CODE, credit: netIncome });
    } else if (netIncome < 0) {
      lines.push({ accountCode: RETAINED_EARNINGS_ACCOUNT_CODE, debit: -netIncome });
    }
    return { lines, netIncome };
  }

  // Real year-end closing (Phase 8), not just a flag flip: posts an actual
  // closing journal entry (sourceType 'year_end_closing') via
  // postJournalEntry, then locks every AccountingPeriod within the fiscal
  // year, and only THEN marks the fiscal year isClosed — so a posting
  // failure never leaves the year marked closed without the entry
  // existing. Refuses to re-close an already-closed year.
  async closeFiscalYear(id: string, schoolSlug: string, closedBy: string) {
    const fy = await this.fiscalYearModel.findOne({ _id: id, schoolSlug }).lean();
    if (!fy) throw new NotFoundException('Fiscal year not found');
    if (fy.isClosed) throw new BadRequestException('This fiscal year is already closed');

    const { lines, netIncome } = await this.computeYearEndClosingLines(schoolSlug, fy);

    if (lines.length > 0) {
      await this.postJournalEntry(schoolSlug, {
        date: fy.endDate,
        reference: `${fy.name} Close`,
        narration: `Year-end closing — ${fy.name} (${netIncome >= 0 ? 'net profit' : 'net loss'} ${Math.abs(netIncome).toFixed(2)} to Retained Earnings)`,
        sourceType: 'year_end_closing', sourceId: String(fy._id), postedBy: closedBy,
        lines,
      });
    }

    // Lock every period within this fiscal year so nothing can be
    // back-posted into a closed year without deliberately reopening a period.
    await this.periodModel.updateMany({ schoolSlug, fiscalYearId: fy._id }, { $set: { status: 'closed' } });

    const updated = await this.fiscalYearModel.findOneAndUpdate(
      { _id: id, schoolSlug },
      { $set: { isClosed: true, closedAt: new Date(), closedBy } },
      { new: true },
    );
    return updated;
  }

  // Auto-seeds a fiscal year covering `date` if none exists yet — postings
  // should never hard-fail just because nobody has configured a fiscal
  // calendar in advance, matching the auto-seed-on-first-access pattern
  // used elsewhere in this app (ExitSettings, AttendanceSettings, etc.).
  private async getOrCreateFiscalYear(schoolSlug: string, date: Date) {
    let fy = await this.fiscalYearModel.findOne({
      schoolSlug, startDate: { $lte: date }, endDate: { $gte: date },
    });
    if (fy) return fy;
    // Default to a July-June academic fiscal year (common for Pakistani
    // schools); schools can create their own to override this default.
    const year = date.getMonth() >= 6 ? date.getFullYear() : date.getFullYear() - 1;
    const startDate = new Date(year, 6, 1);
    const endDate = new Date(year + 1, 5, 30, 23, 59, 59);
    fy = await this.fiscalYearModel.create({
      schoolSlug, startDate, endDate, isActive: true,
      name: `FY ${year}-${String(year + 1).slice(2)}`,
    });
    return fy;
  }

  // ── Accounting Periods ───────────────────────────────────
  async getAccountingPeriods(schoolSlug: string, fiscalYearId?: string) {
    const filter: any = { schoolSlug };
    if (fiscalYearId) filter.fiscalYearId = fiscalYearId;
    return this.periodModel.find(filter).sort({ startDate: 1 });
  }

  async setPeriodStatus(id: string, schoolSlug: string, status: string) {
    const p = await this.periodModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: { status } }, { new: true });
    if (!p) throw new NotFoundException('Accounting period not found');
    return p;
  }

  private async getOrCreatePeriod(schoolSlug: string, date: Date) {
    const startOfMonth = new Date(date.getFullYear(), date.getMonth(), 1);
    const endOfMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0, 23, 59, 59);
    let period = await this.periodModel.findOne({ schoolSlug, startDate: startOfMonth });
    if (period) return period;
    const fy = await this.getOrCreateFiscalYear(schoolSlug, date);
    period = await this.periodModel.create({
      schoolSlug, fiscalYearId: fy._id, startDate: startOfMonth, endDate: endOfMonth,
      name: date.toLocaleString('default', { month: 'long', year: 'numeric' }),
      status: 'open',
    });
    return period;
  }

  // ── Cost Centers ─────────────────────────────────────────
  async getCostCenters(schoolSlug: string) {
    return this.costCenterModel.find({ schoolSlug, isActive: true }).sort({ code: 1 });
  }

  async createCostCenter(data: any) {
    return this.costCenterModel.create(data);
  }

  async updateCostCenter(id: string, schoolSlug: string, data: any) {
    return this.costCenterModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
  }

  // Seeds one cost center per existing Campus so the dimension is usable
  // immediately without a separate manual setup step.
  async seedCostCentersFromCampuses(schoolSlug: string) {
    const campuses = await this.campusModel.find({ schoolSlug } as any).lean().catch(() => []);
    const list = (campuses as any[]).length > 0 ? campuses : [{ name: 'Main Campus', _id: null }];
    const ops = list.map((c: any, i: number) => ({
      updateOne: {
        filter: { schoolSlug, code: `CC-${String(i + 1).padStart(3, '0')}` },
        update: { $setOnInsert: { schoolSlug, code: `CC-${String(i + 1).padStart(3, '0')}`, name: c.name, type: 'campus', isActive: true } },
        upsert: true,
      },
    }));
    await this.costCenterModel.bulkWrite(ops);
    return this.costCenterModel.find({ schoolSlug });
  }

  // Upserts one cost center per active Department (the real Institution Setup
  // module), keyed by a stable derived code so re-running is idempotent and
  // never duplicates. Additive alongside the campus seed above — a school can
  // have both campus-level and department-level cost centers at once.
  async syncCostCentersFromDepartments(schoolSlug: string) {
    const departments = await this.departmentModel.find({ schoolSlug, isActive: true }).lean();
    const ops = departments.map((d: any) => {
      const code = `CC-DEPT-${d.code || String(d._id)}`;
      return {
        updateOne: {
          filter: { schoolSlug, code },
          update: {
            $set: { name: d.name, type: 'department', departmentId: String(d._id), isActive: true },
            $setOnInsert: { schoolSlug, code },
          },
          upsert: true,
        },
      };
    });
    if (ops.length > 0) await this.costCenterModel.bulkWrite(ops);
    return this.costCenterModel.find({ schoolSlug });
  }

  // Best-effort resolve a cost center by matching a campus/department name
  // string (what most transaction records store today) against the
  // configured Cost Centers — returns null rather than throwing if nothing
  // matches, since Cost Center is a reporting dimension, not a required
  // field for a posting to succeed.
  private async resolveCostCenterByName(schoolSlug: string, name?: string) {
    if (!name) return null;
    return this.costCenterModel.findOne({ schoolSlug, name: new RegExp(`^${name}$`, 'i') });
  }

  // ── Accounting Dimensions (Phase 8) ───────────────────────
  // Generalized tagging framework, additive alongside Cost Center (which
  // remains the first-class, most-used dimension). getDimensions/
  // getDimensionValues/createDimension/createDimensionValue are plain CRUD;
  // the interesting part is postJournalEntry's passthrough + existence
  // validation below, and getDimensionReport's aggregation.
  async getDimensions(schoolSlug: string) {
    return this.dimensionModel.find({ schoolSlug, isActive: true }).sort({ name: 1 });
  }

  async createDimension(data: any) {
    return this.dimensionModel.create(data);
  }

  async getDimensionValues(schoolSlug: string, dimensionId: string) {
    return this.dimensionValueModel.find({ schoolSlug, dimensionId, isActive: true }).sort({ code: 1 });
  }

  async createDimensionValue(data: any) {
    const dimension = await this.dimensionModel.findOne({ _id: data.dimensionId, schoolSlug: data.schoolSlug });
    if (!dimension) throw new NotFoundException('Accounting dimension not found');
    return this.dimensionValueModel.create(data);
  }

  // Mirrors getCostCenterReport's exact pattern, grouped by dimension value
  // instead of cost center name.
  async getDimensionReport(schoolSlug: string, dimensionId: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);
    const agg = await this.journalModel.aggregate([
      { $match: { schoolSlug, status: 'posted', ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) } },
      { $unwind: '$lines' },
      { $unwind: '$lines.dimensions' },
      { $match: { 'lines.dimensions.dimensionId': new Types.ObjectId(dimensionId) } },
      { $group: { _id: '$lines.dimensions.valueName', debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } },
      { $sort: { _id: 1 } },
    ]);
    return agg.map((a: any) => ({ valueName: a._id, debit: a.debit, credit: a.credit, net: a.debit - a.credit }));
  }

  // ── Payment Terms ────────────────────────────────────────
  async getPaymentTerms(schoolSlug: string) {
    return this.paymentTermModel.find({ schoolSlug, isActive: true }).sort({ dueDays: 1 });
  }

  async createPaymentTerm(data: any) {
    return this.paymentTermModel.create(data);
  }

  async seedDefaultPaymentTerms(schoolSlug: string) {
    const defaults = [
      { name: 'Due on Receipt', dueDays: 0, isDefault: true },
      { name: 'Net 15', dueDays: 15 },
      { name: 'Net 30', dueDays: 30 },
    ];
    const ops = defaults.map(d => ({
      updateOne: { filter: { schoolSlug, name: d.name }, update: { $setOnInsert: { ...d, schoolSlug, isActive: true } }, upsert: true },
    }));
    await this.paymentTermModel.bulkWrite(ops);
    return this.paymentTermModel.find({ schoolSlug });
  }

  // ── Journal Entry engine ─────────────────────────────────
  private async resolveAccount(schoolSlug: string, code: string) {
    let acc = await this.coaModel.findOne({ schoolSlug, code, isActive: true });
    if (!acc) acc = await this.coaModel.findOne({ schoolSlug, code: SUSPENSE_ACCOUNT_CODE });
    return acc;
  }

  private accountIncreasesOnDebit(type: string) {
    return type === 'asset' || type === 'expense';
  }

  // The core double-entry posting mechanism. Every transaction type
  // (fee, payroll, expense, advance...) ultimately calls this. Rejects
  // any entry that doesn't balance — that guarantee is what makes Trial
  // Balance provably correct rather than just "probably fine."
  async postJournalEntry(schoolSlug: string, dto: {
    date?: Date | string; reference?: string; narration?: string;
    sourceType: string; sourceId?: string; postedBy?: string;
    lines: {
      accountCode: string; costCenterName?: string; debit?: number; credit?: number;
      partnerType?: string; partnerId?: string; partnerName?: string; taxTemplateName?: string;
      bankAccountId?: string; bankAccountName?: string;
      // Phase 8 — optional, additive Accounting Dimensions passthrough.
      // No resolution beyond existence-checking each referenced pair.
      dimensions?: { dimensionId: string; valueId: string }[];
    }[];
  }) {
    if (!dto.lines || dto.lines.length < 2) throw new BadRequestException('A journal entry needs at least two lines');
    const date = dto.date ? new Date(dto.date) : new Date();

    const resolvedLines = await Promise.all(dto.lines.map(async (l) => {
      const debit = Math.round((l.debit || 0) * 100) / 100;
      const credit = Math.round((l.credit || 0) * 100) / 100;
      if (debit > 0 && credit > 0) throw new BadRequestException('A journal line cannot have both a debit and a credit');
      const account = await this.resolveAccount(schoolSlug, l.accountCode);
      if (!account) throw new BadRequestException(`Account ${l.accountCode} not found and no Suspense account is configured — run Seed Default COA first`);
      const costCenter = l.costCenterName ? await this.resolveCostCenterByName(schoolSlug, l.costCenterName) : null;

      // Phase 8 — resolve/validate any dimension tags on this line. A
      // referenced dimensionId/valueId that doesn't exist is dropped
      // silently (a reporting dimension must never block a real posting,
      // same convention as costCenterName above), not thrown — the
      // absence of a match is indistinguishable from never having sent one.
      let dimensions: { dimensionId: any; dimensionName: string; valueId: any; valueName: string }[] = [];
      if (l.dimensions?.length) {
        dimensions = (await Promise.all(l.dimensions.map(async (d) => {
          if (!d?.dimensionId || !d?.valueId) return null;
          const [dim, val] = await Promise.all([
            this.dimensionModel.findOne({ _id: d.dimensionId, schoolSlug }),
            this.dimensionValueModel.findOne({ _id: d.valueId, schoolSlug, dimensionId: d.dimensionId }),
          ]);
          if (!dim || !val) return null;
          return { dimensionId: dim._id, dimensionName: dim.name, valueId: val._id, valueName: val.name };
        }))).filter((d): d is NonNullable<typeof d> => !!d);
      }

      return {
        accountCode: account.code, accountName: account.name,
        costCenterId: costCenter?._id || null, costCenterName: costCenter?.name,
        debit, credit,
        partnerType: l.partnerType || null, partnerId: l.partnerId, partnerName: l.partnerName,
        isUnmapped: account.code === SUSPENSE_ACCOUNT_CODE && account.code !== l.accountCode,
        taxTemplateName: l.taxTemplateName,
        // Phase 6 — optional bank-account link, see JournalLine.bankAccountId.
        bankAccountId: l.bankAccountId || null,
        bankAccountName: l.bankAccountName,
        // Phase 8 — optional, additive dimension tags, see above.
        dimensions,
        _accountDoc: account,
      };
    }));

    const totalDebit = resolvedLines.reduce((s, l) => s + l.debit, 0);
    const totalCredit = resolvedLines.reduce((s, l) => s + l.credit, 0);
    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      throw new BadRequestException(`Journal entry does not balance: debit ${totalDebit} vs credit ${totalCredit}`);
    }

    const period = await this.getOrCreatePeriod(schoolSlug, date);

    const entry = await this.journalModel.create({
      schoolSlug, date, reference: dto.reference, narration: dto.narration,
      sourceType: dto.sourceType, sourceId: dto.sourceId, postedBy: dto.postedBy,
      periodId: period._id, fiscalYearId: period.fiscalYearId,
      status: 'posted', postedAt: new Date(),
      totalDebit, totalCredit,
      lines: resolvedLines.map(({ _accountDoc, ...rest }) => rest),
    });

    // Update running balances per the account's normal balance side.
    for (const l of resolvedLines) {
      const acc = l._accountDoc;
      const increases = this.accountIncreasesOnDebit(acc.type);
      const delta = increases ? (l.debit - l.credit) : (l.credit - l.debit);
      await this.coaModel.updateOne({ _id: acc._id }, { $inc: { currentBalance: delta } });
    }

    return entry;
  }

  async getJournalEntries(schoolSlug: string, query: any = {}) {
    const { page = 1, limit = 30, sourceType, from, to } = query;
    const { skip } = paged(page, limit);
    // Phase 8 — templates (isTemplate: true) are a saved shape, never a
    // real posting, so they're excluded from the normal Journal Entries
    // list exactly like they're excluded from every balance report
    // (getTrialBalance/getGeneralLedger/etc. already filter status:
    // 'posted', and templates are always status: 'draft').
    const filter: any = { schoolSlug, isTemplate: { $ne: true } };
    if (sourceType) filter.sourceType = sourceType;
    if (from || to) { filter.date = {}; if (from) filter.date.$gte = new Date(from); if (to) filter.date.$lte = new Date(to); }
    const [data, total] = await Promise.all([
      this.journalModel.find(filter).sort({ date: -1, createdAt: -1 }).skip(skip).limit(limit),
      this.journalModel.countDocuments(filter),
    ]);
    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  // ── Journal Entry Templates (Phase 8) ─────────────────────
  // JournalEntry.isTemplate/templateName have existed on the schema since
  // Phase 1 but were never actually used anywhere until now. A template is
  // a JournalEntry doc with isTemplate: true, status: 'draft' — it is
  // never counted in any balance/report aggregation because every report
  // method filters status: 'posted' (verified across the whole service),
  // and it's excluded from getJournalEntries above too.
  async saveAsTemplate(schoolSlug: string, journalEntryId: string, templateName: string) {
    const source = await this.journalModel.findOne({ _id: journalEntryId, schoolSlug }).lean();
    if (!source) throw new NotFoundException('Journal entry not found');
    if (!templateName) throw new BadRequestException('templateName is required');
    const lines = (source.lines || []).map((l: any) => ({
      accountCode: l.accountCode, accountName: l.accountName,
      costCenterId: l.costCenterId, costCenterName: l.costCenterName,
      debit: l.debit, credit: l.credit,
      partnerType: l.partnerType, partnerId: l.partnerId, partnerName: l.partnerName,
      taxTemplateName: l.taxTemplateName,
      bankAccountId: l.bankAccountId, bankAccountName: l.bankAccountName,
      dimensions: l.dimensions || [],
    }));
    return this.journalModel.create({
      schoolSlug, date: new Date(), sourceType: 'manual',
      reference: source.reference, narration: source.narration,
      isTemplate: true, templateName, status: 'draft',
      lines, totalDebit: source.totalDebit, totalCredit: source.totalCredit,
    });
  }

  async getTemplates(schoolSlug: string) {
    return this.journalModel.find({ schoolSlug, isTemplate: true }).sort({ templateName: 1 });
  }

  // Instantiates a new REAL journal entry (posted, isTemplate: false) from
  // a saved template's line shape — useful for recurring entries like
  // monthly accruals. `overrides.lines`, if given, fully replaces the
  // template's lines (e.g. a different month's accrual amount); everything
  // else about posting (balance check, period resolution, running-balance
  // updates) goes through the normal postJournalEntry path.
  async createFromTemplate(schoolSlug: string, templateId: string, date: Date | string, overrides: { narration?: string; reference?: string; lines?: any[] } = {}, postedBy?: string) {
    const template = await this.journalModel.findOne({ _id: templateId, schoolSlug, isTemplate: true }).lean();
    if (!template) throw new NotFoundException('Journal entry template not found');
    const lines = overrides.lines?.length ? overrides.lines : (template.lines || []).map((l: any) => ({
      accountCode: l.accountCode, costCenterName: l.costCenterName, debit: l.debit, credit: l.credit,
      partnerType: l.partnerType, partnerId: l.partnerId, partnerName: l.partnerName,
      taxTemplateName: l.taxTemplateName, bankAccountId: l.bankAccountId, bankAccountName: l.bankAccountName,
      dimensions: (l.dimensions || []).map((d: any) => ({ dimensionId: String(d.dimensionId), valueId: String(d.valueId) })),
    }));
    return this.postJournalEntry(schoolSlug, {
      date, postedBy,
      reference: overrides.reference || template.reference,
      narration: overrides.narration || `${template.narration || ''} (from template: ${template.templateName})`.trim(),
      sourceType: 'manual', sourceId: String(template._id),
      lines,
    });
  }

  async deleteTemplate(schoolSlug: string, id: string) {
    const res = await this.journalModel.deleteOne({ _id: id, schoolSlug, isTemplate: true });
    if (res.deletedCount === 0) throw new NotFoundException('Journal entry template not found');
    return { success: true };
  }

  // ── Auto-posting hooks (called from Invoice/Payment/Expense flows) ──
  private mapExpenseCategoryToAccount(category: string): string {
    const c = (category || '').toLowerCase();
    if (c.includes('utilit')) return '5100';
    if (c.includes('maint') || c.includes('repair')) return '5200';
    if (c.includes('academic') || c.includes('supp')) return '5300';
    if (c.includes('market') || c.includes('advert')) return '5400';
    if (c.includes('salar') || c.includes('wage')) return '5000';
    return '5600'; // Other Operating Expenses
  }

  // Public - other modules settling a payable/receivable via bank or cash
  // (e.g. HrService's payroll payment) reuse this instead of duplicating
  // the Cash-vs-Bank account mapping.
  mapPaymentMethodToAccount(method: string): string {
    return method === 'cash' ? '1000' : '1100'; // Cash vs Bank Accounts
  }

  private mapInvoiceTypeToRevenueAccount(type: string): string {
    if (type === 'admission') return '4100';
    if (type === 'transport') return '4200';
    return '4000'; // Tuition Fee Revenue (default)
  }

  // Phase 3 — resolves the sales tax to apply to a fee invoice (or the
  // purchase tax to apply to a vendor bill line): checks active TaxRules
  // in priority order first (a single-condition override, e.g. "campus X
  // is exempt"), then falls back to the ItemTaxTemplate default for
  // (direction, itemType). Returns null (no tax) rather than throwing —
  // tax resolution is fully optional so schools with no tax configured
  // see zero behavior change.
  private async resolveTaxForLine(schoolSlug: string, direction: 'sales' | 'purchase', itemType: string, context: Record<string, any> = {}) {
    try {
      const rules = await this.taxRuleModel.find({ schoolSlug, isActive: true }).sort({ priority: 1 }).populate('taxTemplateId');
      for (const rule of rules as any[]) {
        const cond = rule.condition;
        if (!cond?.field) continue;
        const ctxValue = context?.[cond.field];
        if (ctxValue === undefined || ctxValue === null) continue;
        const matches = (cond.operator || 'eq') === 'eq' && String(ctxValue) === String(cond.value);
        if (!matches) continue;
        const template = rule.taxTemplateId as any;
        if (template && template.isActive && (template.type === direction || (direction === 'purchase' && template.type === 'withholding'))) {
          return template;
        }
      }

      if (!itemType) return null;
      const itemTemplate = await this.itemTaxTemplateModel.findOne({ schoolSlug, direction, itemType, isActive: true }).populate('taxTemplateId');
      const template = itemTemplate?.taxTemplateId as any;
      if (template && template.isActive) return template;
      return null;
    } catch {
      return null; // tax resolution must never block the underlying transaction
    }
  }

  // Computes the tax amount for a given base amount using a resolved
  // TaxTemplate ('percentage' scales with the amount, 'fixed' is a flat
  // charge regardless of amount). Returns 0 if no template resolves.
  private async computeSalesTax(schoolSlug: string, itemType: string, context: Record<string, any>, baseAmount: number) {
    const taxTemplate = await this.resolveTaxForLine(schoolSlug, 'sales', itemType, context);
    if (!taxTemplate) return { taxAmount: 0, taxTemplate: null as any };
    const taxAmount = taxTemplate.computationMethod === 'fixed'
      ? Math.round((taxTemplate.rate || 0) * 100) / 100
      : Math.round(baseAmount * (taxTemplate.rate || 0)) / 100;
    return { taxAmount, taxTemplate };
  }

  private async postFeeInvoiceJournal(schoolSlug: string, invoice: any, taxTemplate?: any) {
    if (!invoice.totalAmount) return; // nothing to post for a zero-value invoice
    try {
      // Phase 5 — multi-currency: the ledger always stays in the school's
      // base currency. When invoice.baseCurrencyAmount is unset (the
      // overwhelming common case — no currency configured), postTotal
      // equals invoice.totalAmount exactly, so this is byte-identical to
      // pre-Phase-5 behavior. When set (a foreign-currency invoice), the
      // FOREIGN totalTax is converted at the same booked rate so revenue
      // and tax scale together with the AR debit.
      const isForeign = invoice.baseCurrencyAmount != null && invoice.baseCurrencyAmount !== invoice.totalAmount;
      const postTotal = isForeign ? invoice.baseCurrencyAmount : invoice.totalAmount;
      const taxAmount = isForeign
        ? Math.round((invoice.totalTax || 0) * (invoice.exchangeRate || 1) * 100) / 100
        : Math.round((invoice.totalTax || 0) * 100) / 100;
      // The tax portion must never inflate revenue — the school doesn't
      // keep the tax, it's a pass-through liability — so revenue is
      // recognized net of tax while AR is debited for the tax-inclusive total.
      const revenueAmount = Math.round((postTotal - taxAmount) * 100) / 100;
      const partner = { partnerType: 'student', partnerId: String(invoice.studentId || ''), partnerName: invoice.studentName, costCenterName: invoice.campus };
      // Transport lines on a fee challan are recognised as Transport Fee
      // Revenue (4200) rather than folded into tuition. Base-currency
      // invoices only - a foreign-currency invoice posts as before.
      const transportRevenue = !isForeign && invoice.type !== 'transport'
        ? Math.min(revenueAmount, Math.round((invoice.items || [])
          .filter((it: any) => it?.feeHead === 'transport')
          .reduce((sum: number, it: any) => sum + (Number(it.netAmount ?? it.amount) || 0), 0) * 100) / 100)
        : 0;
      const lines: any[] = [
        { accountCode: '1200', debit: postTotal, ...partner },
      ];
      if (revenueAmount - transportRevenue > 0 || transportRevenue <= 0) {
        lines.push({ accountCode: this.mapInvoiceTypeToRevenueAccount(invoice.type), credit: Math.round((revenueAmount - transportRevenue) * 100) / 100, ...partner });
      }
      if (transportRevenue > 0) lines.push({ accountCode: '4200', credit: transportRevenue, ...partner });
      if (taxAmount > 0) {
        lines.push({
          accountCode: taxTemplate?.accountCode || '2400',
          credit: taxAmount,
          partnerType: 'student', partnerId: String(invoice.studentId || ''), partnerName: invoice.studentName,
          costCenterName: invoice.campus,
          taxTemplateName: taxTemplate?.name,
        });
      }
      await this.postJournalEntry(schoolSlug, {
        date: invoice.createdAt || new Date(),
        reference: invoice.invoiceNumber,
        narration: `Fee invoice ${invoice.invoiceNumber} — ${invoice.studentName}`,
        sourceType: 'fee_invoice', sourceId: String(invoice._id),
        lines,
      });
    } catch (err: any) {
      // A ledger posting failure must never block the underlying business
      // transaction (a fee invoice must still be creatable even if, say,
      // COA hasn't been seeded yet) — surfaced instead via getJournalEntries
      // gaps being visible in the Trial Balance, not a hard failure here.
    }
  }

  // Phase 5 — `fx` carries the (optional) realized FX gain/loss produced
  // when a foreign-currency invoice is settled at a rate different from
  // the one it was booked at. When omitted (the default — a base-currency
  // payment), cashBaseAmount/arBaseAmount both default to payment.amount
  // and no FX line is posted, so this is byte-identical to pre-Phase-5
  // behavior. See recordPayment for how `fx` is computed and a worked
  // numeric example proving the entry balances in both branches.
  private async postFeePaymentJournal(
    schoolSlug: string, invoice: any, payment: any,
    fx: { cashBaseAmount?: number; arBaseAmount?: number; fxDifference?: number } = {},
  ) {
    if (!payment.amount) return;
    try {
      const cashBaseAmount = fx.cashBaseAmount ?? payment.amount;
      const arBaseAmount = fx.arBaseAmount ?? payment.amount;
      const fxDifference = fx.fxDifference || 0;
      const lines: any[] = [
        { accountCode: this.mapPaymentMethodToAccount(payment.paymentMethod), debit: cashBaseAmount, partnerType: 'student', partnerId: String(invoice.studentId || ''), partnerName: invoice.studentName, costCenterName: invoice.campus, bankAccountId: payment.bankAccountId, bankAccountName: payment.bankAccountName },
        { accountCode: '1200', credit: arBaseAmount, partnerType: 'student', partnerId: String(invoice.studentId || ''), partnerName: invoice.studentName, costCenterName: invoice.campus },
      ];
      if (fxDifference > 0) {
        // Foreign currency strengthened vs base since the invoice was
        // booked — the school received more base-currency value than
        // expected: a realized gain (credit, per FX_GAIN_LOSS_ACCOUNT_CODE's
        // convention).
        lines.push({ accountCode: FX_GAIN_LOSS_ACCOUNT_CODE, credit: fxDifference, partnerType: 'student', partnerId: String(invoice.studentId || ''), partnerName: invoice.studentName });
      } else if (fxDifference < 0) {
        lines.push({ accountCode: FX_GAIN_LOSS_ACCOUNT_CODE, debit: -fxDifference, partnerType: 'student', partnerId: String(invoice.studentId || ''), partnerName: invoice.studentName });
      }
      await this.postJournalEntry(schoolSlug, {
        date: payment.paymentDate || new Date(),
        reference: payment.receiptNumber,
        narration: `Fee payment ${payment.receiptNumber} — ${invoice.studentName}`,
        sourceType: 'fee_payment', sourceId: String(payment._id),
        lines,
      });
    } catch (err: any) { /* see postFeeInvoiceJournal note */ }
  }

  private async postExpensePaidJournal(schoolSlug: string, expense: any) {
    if (!expense.amount) return;
    // Explicit Cost Center (if the expense was tagged with one) takes
    // priority over the Department/Campus fallback — see the
    // Expense.costCenterId/costCenterName comment in finance.schema.ts.
    const costCenterName = expense.costCenterName || expense.departmentId || expense.campusId;
    const partnerName = expense.vendorName || expense.paidTo;

    // Withholding is applied at PAY time, not at creation — same convention
    // as recordVendorPayment. `withholdingAmount` was already computed as a
    // preview when the expense was created (see createExpense); re-resolve
    // the category here only to get its accountCode for the journal line.
    let withholdingAmount = Number(expense.withholdingAmount || 0);
    let withholdingAccountCode: string | null = null;
    let withholdingCategoryName: string | undefined;
    if (withholdingAmount > 0 && expense.withholdingCategoryId) {
      const category = await this.withholdingCategoryModel.findOne({ _id: expense.withholdingCategoryId, schoolSlug, isActive: true });
      if (category) {
        withholdingAccountCode = category.accountCode;
        withholdingCategoryName = category.name;
      } else {
        withholdingAmount = 0; // category was deactivated/removed since creation — don't withhold against a dead account
      }
    }
    const cashAmount = Math.round((expense.amount - withholdingAmount) * 100) / 100;

    try {
      const lines: any[] = [
        { accountCode: this.mapExpenseCategoryToAccount(expense.category), debit: expense.amount, partnerType: 'vendor', partnerName, costCenterName },
        { accountCode: this.mapPaymentMethodToAccount(expense.paymentMethod), credit: cashAmount, partnerType: 'vendor', partnerName, costCenterName, bankAccountId: expense.bankAccountId, bankAccountName: expense.bankAccountName },
      ];
      if (withholdingAmount > 0 && withholdingAccountCode) {
        lines.push({ accountCode: withholdingAccountCode, credit: withholdingAmount, partnerType: 'vendor', partnerName, costCenterName, taxTemplateName: withholdingCategoryName });
      }
      await this.postJournalEntry(schoolSlug, {
        date: new Date(),
        reference: expense.expenseNo,
        narration: `Expense ${expense.expenseNo} — ${expense.title}`,
        sourceType: 'expense', sourceId: String(expense._id),
        lines,
      });
    } catch (err: any) { /* see postFeeInvoiceJournal note */ }
  }

  // ── Reports — audit-grade, sourced from real journal postings ────
  async getTrialBalance(schoolSlug: string, asOf?: string) {
    const accounts = await this.coaModel.find({ schoolSlug, isActive: true }).sort({ code: 1 }).lean();
    const dateFilter = asOf ? { date: { $lte: new Date(asOf) } } : {};
    const agg = await this.journalModel.aggregate([
      { $match: { schoolSlug, status: 'posted', ...dateFilter } },
      { $unwind: '$lines' },
      { $group: { _id: '$lines.accountCode', debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } },
    ]);
    const byCode = new Map(agg.map((a: any) => [a._id, a]));

    // Phase 8 — resolve the fiscal year in scope (the one containing
    // `asOf`, or else the school's currently active fiscal year) and look
    // up any per-year OpeningBalance rows for it. When none exist for a
    // given account (the default for every school that has never used
    // this feature), fall back to the flat ChartOfAccount.openingBalance
    // field exactly as before Phase 8 — so behavior is unchanged unless a
    // school has actually set a per-year opening balance.
    const fyMatch = asOf
      ? { schoolSlug, startDate: { $lte: new Date(asOf) }, endDate: { $gte: new Date(asOf) } }
      : { schoolSlug, isActive: true };
    const scopedFy = await this.fiscalYearModel.findOne(fyMatch).sort({ startDate: -1 }).lean();
    const openingBalances = scopedFy
      ? await this.openingBalanceModel.find({ schoolSlug, fiscalYearId: scopedFy._id }).lean()
      : [];
    const obByCode = new Map(openingBalances.map((o: any) => [o.accountCode, o.amount]));

    const rows = accounts.map((a: any) => {
      const totals = byCode.get(a.code) || { debit: 0, credit: 0 };
      const net = this.accountIncreasesOnDebit(a.type) ? (totals.debit - totals.credit) : (totals.credit - totals.debit);
      const opening = obByCode.has(a.code) ? obByCode.get(a.code) : (a.openingBalance || 0);
      return { code: a.code, name: a.name, type: a.type, debit: totals.debit, credit: totals.credit, balance: opening + net };
    }).filter(r => r.debit > 0 || r.credit > 0 || r.balance !== 0);
    const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
    const totalCredit = rows.reduce((s, r) => s + r.credit, 0);
    return { rows, totalDebit, totalCredit, isBalanced: Math.abs(totalDebit - totalCredit) < 0.01 };
  }

  /** Balance Sheet — Assets = Liabilities + Equity, as of a single date
   * (item 42). A balance sheet is a snapshot of financial POSITION, not a
   * period activity report like Trial Balance's debit/credit columns, so
   * this deliberately takes only `asOf` and never a from/to range - there
   * is no accounting meaning to "assets between two dates." Reuses the
   * exact same account-balance computation as getTrialBalance (posted
   * journal lines through `asOf`, plus any per-fiscal-year opening
   * balances) rather than duplicating that logic, then groups by account
   * type. Revenue and Expense accounts aren't balance-sheet lines on their
   * own - their net (this year's not-yet-closed income/loss) is rolled
   * into Equity as "Retained Earnings (current period)," same as any
   * real accounting system does before a formal year-end closing entry. */
  async getBalanceSheet(schoolSlug: string, asOf?: string) {
    const tb = await this.getTrialBalance(schoolSlug, asOf);
    const assets = tb.rows.filter(r => r.type === 'asset');
    const liabilities = tb.rows.filter(r => r.type === 'liability');
    const equity = tb.rows.filter(r => r.type === 'equity');
    const revenue = tb.rows.filter(r => r.type === 'revenue');
    const expense = tb.rows.filter(r => r.type === 'expense');

    const sum = (rows: typeof tb.rows) => rows.reduce((s, r) => s + r.balance, 0);
    const totalAssets = sum(assets);
    const totalLiabilities = sum(liabilities);
    const netIncome = sum(revenue) - sum(expense);
    const totalEquity = sum(equity) + netIncome;

    return {
      asOf: asOf || null,
      assets,
      liabilities,
      equity,
      currentPeriodNetIncome: Math.round(netIncome * 100) / 100,
      totalAssets: Math.round(totalAssets * 100) / 100,
      totalLiabilities: Math.round(totalLiabilities * 100) / 100,
      totalEquity: Math.round(totalEquity * 100) / 100,
      // Should be ~0 for a healthy ledger: Assets - (Liabilities + Equity).
      isBalanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01,
    };
  }

  async getGeneralLedger(schoolSlug: string, accountCode: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);
    const entries = await this.journalModel.find({
      schoolSlug, status: 'posted', 'lines.accountCode': accountCode,
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}),
    }).sort({ date: 1, createdAt: 1 }).lean();

    let running = 0;
    const account = await this.coaModel.findOne({ schoolSlug, code: accountCode }).lean();
    const increases = account ? this.accountIncreasesOnDebit((account as any).type) : true;
    const rows = entries.flatMap((e: any) =>
      e.lines.filter((l: any) => l.accountCode === accountCode).map((l: any) => {
        running += increases ? (l.debit - l.credit) : (l.credit - l.debit);
        return {
          date: e.date, entryNo: e.entryNo, narration: e.narration, reference: e.reference,
          debit: l.debit, credit: l.credit, runningBalance: running,
          partnerName: l.partnerName, costCenterName: l.costCenterName,
        };
      }),
    );
    return { account, rows };
  }

  // Powers both "Students and Parents Ledger" and "Supplier Ledger" —
  // same journal data, filtered by the partner dimension.
  async getPartnerLedger(schoolSlug: string, partnerType: string, partnerId?: string, partnerName?: string) {
    const match: any = { schoolSlug, status: 'posted', 'lines.partnerType': partnerType };
    const entries = await this.journalModel.find(match).sort({ date: 1, createdAt: 1 }).lean();
    let running = 0;
    const rows = entries.flatMap((e: any) =>
      e.lines
        .filter((l: any) => l.partnerType === partnerType
          && (!partnerId || l.partnerId === partnerId)
          && (!partnerName || l.partnerName === partnerName))
        .map((l: any) => {
          running += l.debit - l.credit;
          return {
            date: e.date, entryNo: e.entryNo, narration: e.narration, accountCode: l.accountCode, accountName: l.accountName,
            debit: l.debit, credit: l.credit, runningBalance: running, partnerName: l.partnerName,
          };
        }),
    );
    return rows;
  }

  // Cost-center actuals must be account-type aware: a posted transaction
  // (e.g. a paid expense) tags BOTH its legs with the same costCenterName
  // (the expense-recognition leg and the cash/bank settlement leg), so a
  // naive debit-minus-credit net grouped only by costCenterName cancels a
  // transaction against itself and always nets to zero. Instead we group by
  // (costCenterName, accountCode), then only count the expense-type leg(s)
  // toward "actual spend" — mirroring how Trial Balance derives a
  // correctly-signed balance per account via accountIncreasesOnDebit.
  async getCostCenterReport(schoolSlug: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);
    const agg = await this.journalModel.aggregate([
      { $match: { schoolSlug, status: 'posted', ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) } },
      { $unwind: '$lines' },
      { $match: { 'lines.costCenterName': { $ne: null } } },
      {
        $group: {
          _id: { costCenterName: '$lines.costCenterName', accountCode: '$lines.accountCode' },
          debit: { $sum: '$lines.debit' },
          credit: { $sum: '$lines.credit' },
        },
      },
    ]);
    const accounts = await this.coaModel.find({ schoolSlug }, { code: 1, type: 1 }).lean();
    const typeByCode = new Map(accounts.map((a: any) => [a.code, a.type]));
    const byCostCenter = new Map<string, { debit: number; credit: number; net: number }>();
    for (const row of agg) {
      const costCenterName = row._id.costCenterName;
      const accountType = typeByCode.get(row._id.accountCode);
      const existing = byCostCenter.get(costCenterName) || { debit: 0, credit: 0, net: 0 };
      existing.debit += row.debit;
      existing.credit += row.credit;
      // Only the expense-type leg of a transaction contributes to "actual
      // spend" for budget tracking; the offsetting cash/bank/payable leg
      // posted under the same cost center is excluded from the spend total
      // (its raw debit/credit is still folded into the totals above for
      // transparency on the report).
      if (accountType === 'expense') {
        const increasesOnDebit = this.accountIncreasesOnDebit(accountType);
        existing.net += increasesOnDebit ? (row.debit - row.credit) : (row.credit - row.debit);
      }
      byCostCenter.set(costCenterName, existing);
    }
    return Array.from(byCostCenter.entries())
      .map(([costCenterName, v]) => ({ costCenterName, debit: v.debit, credit: v.credit, net: v.net }))
      .sort((a, b) => (a.costCenterName < b.costCenterName ? -1 : a.costCenterName > b.costCenterName ? 1 : 0));
  }

  // ── Fee Structures ───────────────────────────────────────
  // Superseded versions are hidden by default (see updateFeeStructure) - a
  // school picking a structure to assign or bill from should only ever see
  // the current one, not every historical version stacked on top of it.
  async getFeeStructures(schoolSlug: string, grade?: string, year?: string, includeSuperseded = false) {
    const filter: any = { schoolSlug, isActive: true };
    if (!includeSuperseded) filter.status = { $ne: 'superseded' };
    if (grade) filter.grade = grade;
    if (year) filter.academicYear = year;
    const structures = await this.feeStructModel.find(filter).sort({ grade: 1 }).lean();

    // Item 40 — let the edit UI warn UP FRONT (before the admin even opens
    // Save) whether this structure already has real invoices billed
    // against it, so a pricing-relevant edit's consequences are explained
    // before committing rather than only in the small caption text under
    // the form. One aggregation for the whole list instead of an
    // exists()-per-structure round trip.
    const billedCounts = await this.invoiceModel.aggregate([
      { $match: { schoolSlug, isDeleted: { $ne: true }, 'items.feeStructureId': { $in: structures.map((s: any) => s._id) } } },
      { $unwind: '$items' },
      { $match: { 'items.feeStructureId': { $in: structures.map((s: any) => s._id) } } },
      { $group: { _id: '$items.feeStructureId', count: { $sum: 1 } } },
    ]);
    const billedCountByStructureId = new Map(billedCounts.map((b: any) => [String(b._id), b.count]));
    return structures.map((s: any) => ({
      ...s,
      billedInvoiceCount: billedCountByStructureId.get(String(s._id)) || 0,
    }));
  }

  async createFeeStructure(data: any) {
    const total = (data.items || []).reduce((a: number, i: any) => a + (i.amount - (i.discount || 0)), 0);
    const fs = new this.feeStructModel({ ...data, totalAmount: total });
    return fs.save();
  }

  // Pricing-relevant fields that, if changed on a structure that has
  // already billed real invoices, must NOT be mutated in place - see
  // FEE-01. Non-pricing edits (name typo, isActive toggle, notes) on an
  // already-billed structure are still safe to apply directly, since they
  // don't retroactively change what anyone was actually charged.
  private readonly FEE_STRUCTURE_PRICING_FIELDS = ['items', 'totalAmount', 'dueDay', 'lateFinePerDay', 'lateFeeAmount', 'gracePeriodDays', 'frequency', 'isTaxable', 'defaultDiscountType', 'defaultDiscountValue'];

  async updateFeeStructure(id: string, schoolSlug: string, data: any) {
    const existing = await this.feeStructModel.findOne({ _id: id, schoolSlug }).lean();
    if (!existing) throw new NotFoundException('Fee structure not found');

    const changesPricing = this.FEE_STRUCTURE_PRICING_FIELDS.some(f => f in data && JSON.stringify(data[f]) !== JSON.stringify((existing as any)[f]));
    const hasInvoices = changesPricing && await this.invoiceModel.exists({ schoolSlug, 'items.feeStructureId': id, isDeleted: { $ne: true } });

    if (!hasInvoices) {
      const total = data.items ? data.items.reduce((a: number, i: any) => a + (i.amount - (i.discount || 0)), 0) : undefined;
      return this.feeStructModel.findOneAndUpdate(
        { _id: id, schoolSlug },
        { $set: { ...data, ...(total !== undefined ? { totalAmount: total } : {}) } },
        { new: true },
      );
    }

    // Real financial history exists against this exact pricing - version
    // instead of overwriting it. The old document is marked superseded
    // (kept forever, still readable on every already-issued challan/report
    // that references it) and a new document carries the change forward.
    const merged = { ...existing, ...data };
    delete (merged as any)._id;
    delete (merged as any).createdAt;
    delete (merged as any).updatedAt;
    const total = merged.items ? merged.items.reduce((a: number, i: any) => a + (i.amount - (i.discount || 0)), 0) : existing.totalAmount;
    const nextVersion = await this.feeStructModel.create({
      ...merged, totalAmount: total,
      version: (existing.version || 1) + 1,
      previousVersionId: existing._id,
      status: 'active',
      effectiveFrom: data.effectiveFrom ? new Date(data.effectiveFrom) : new Date(),
    });
    await this.feeStructModel.updateOne(
      { _id: id },
      { $set: { status: 'superseded', isActive: false, effectiveTo: nextVersion.effectiveFrom } },
    );
    return nextVersion;
  }

  // A structure that has never actually billed anything (no invoice line
  // item references it) is safe to remove outright - unlike
  // updateFeeStructure's "version instead of mutate" rule, which only
  // exists to protect real financial history. Deactivating (isActive:
  // false via updateFeeStructure) already covers "stop using this" for a
  // structure WITH billing history; this covers "this was a mistake, make
  // it go away entirely" for one without any. Any StudentFeeAssignment
  // pointing at it is cascade-removed too (a pure targeting pointer, not a
  // financial record - keeping a dangling reference to a deleted
  // structure would be worse than removing it).
  async deleteFeeStructure(id: string, schoolSlug: string) {
    const existing = await this.feeStructModel.findOne({ _id: id, schoolSlug }).lean();
    if (!existing) throw new NotFoundException('Fee structure not found');

    const billedCount = await this.invoiceModel.countDocuments({ schoolSlug, 'items.feeStructureId': id, isDeleted: { $ne: true } });
    if (billedCount > 0) {
      throw new BadRequestException(
        `"${(existing as any).name}" has already billed ${billedCount} invoice(s) - it can't be deleted without breaking those records. Deactivate it instead (toggle it Inactive) to stop it from being used going forward.`,
      );
    }

    const assignmentResult = await this.studentFeeAssignmentModel.deleteMany({ schoolSlug, feeStructureId: id });
    await this.feeStructModel.deleteOne({ _id: id, schoolSlug });
    return { message: 'Deleted', removedAssignments: assignmentResult.deletedCount || 0 };
  }

  /** Bulk convenience for removing several fee structures at once (a school
   * cleaning up duplicate/mistaken entries) - runs each id through the same
   * single-delete rule (never billed an invoice) so an already-billed
   * structure in the selection is reported, not silently skipped or, worse,
   * force-deleted and breaking its invoices' feeStructureId references. */
  async bulkDeleteFeeStructures(ids: string[], schoolSlug: string) {
    const deleted: string[] = [];
    const failed: { id: string; name?: string; message: string }[] = [];
    for (const id of ids) {
      try {
        const result = await this.deleteFeeStructure(id, schoolSlug);
        deleted.push(id);
        void result;
      } catch (err: any) {
        const existing = await this.feeStructModel.findOne({ _id: id, schoolSlug }).select('name').lean();
        failed.push({ id, name: (existing as any)?.name, message: err?.message || 'Failed to delete' });
      }
    }
    return { deleted: deleted.length, failed };
  }

  // ── Invoices ─────────────────────────────────────────────
  async getInvoices(schoolSlug: string, query: any) {
    const { page = 1, limit = 20, status, grade, section, month, studentId, academicYear, campus, from, to } = query;
    const { skip } = paged(page, limit);
    const filter: any = { schoolSlug, isDeleted: { $ne: true } };
    if (status) filter.status = status;
    if (grade) filter.grade = grade;
    if (section) filter.section = section;
    if (month) filter.month = month;
    if (academicYear) filter.academicYear = academicYear;
    if (campus) filter.campus = campus;
    if (studentId) filter.studentId = new Types.ObjectId(studentId);
    // FEE-07: dedicated Fee & Challan Report reuses this endpoint with a
    // createdAt date-range filter (in addition to the existing `month`
    // filter, which stays exact-match for the other tabs' use of this
    // same endpoint).
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = new Date(from);
      if (to) filter.createdAt.$lte = new Date(to);
    }
    const [data, total] = await Promise.all([
      this.invoiceModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      this.invoiceModel.countDocuments(filter),
    ]);
    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  async createInvoice(data: any) {
    const subtotal = (data.items || []).reduce((a: number, i: any) => a + i.amount, 0);
    const totalDiscount = (data.items || []).reduce((a: number, i: any) => a + (i.discount || 0), 0);
    const netBeforeTax = subtotal - totalDiscount;

    // Phase 3 — auto-resolve sales tax for this invoice (no-op if the
    // school hasn't configured any TaxTemplate/ItemTaxTemplate/TaxRule).
    const { taxAmount: totalTax, taxTemplate } = await this.computeSalesTax(
      data.schoolSlug, data.type || 'fee', { grade: data.grade, campus: data.campus }, netBeforeTax,
    );
    const totalAmount = Math.round((netBeforeTax + totalTax) * 100) / 100;

    // Phase 5 — multi-currency: only resolved when the caller actually
    // passes a currencyCode different from the school's base currency;
    // otherwise exchangeRate/baseCurrencyAmount stay undefined and
    // postFeeInvoiceJournal posts totalAmount exactly as before.
    let exchangeRate: number | undefined;
    let baseCurrencyAmount: number | undefined;
    const baseCurrency = await this.getBaseCurrencyCode(data.schoolSlug);
    if (data.currencyCode && data.currencyCode !== baseCurrency) {
      exchangeRate = await this.getRateOn(data.schoolSlug, data.currencyCode, new Date());
      baseCurrencyAmount = Math.round(totalAmount * exchangeRate * 100) / 100;
    }

    const inv = new this.invoiceModel({
      ...data,
      subtotal, totalDiscount, totalTax, totalAmount, balanceDue: totalAmount,
      exchangeRate, baseCurrencyAmount,
      campusId: await this.resolveInvoiceCampusId(data),
    });
    await inv.save();
    await this.postFeeInvoiceJournal(data.schoolSlug, inv, taxTemplate);
    return inv;
  }

  // Resolves the campusId to stamp on a new invoice: an explicit
  // data.campusId wins; otherwise fall back to the linked student's own
  // campusId. Neither being set (e.g. a non-student invoice type) leaves
  // it null, meaning "school-wide/unscoped" like everywhere else in the
  // app - which is honest, since there's genuinely nothing to attribute
  // it to.
  private async resolveInvoiceCampusId(data: any): Promise<any> {
    if (data.campusId) return new Types.ObjectId(data.campusId);
    if (data.studentId) {
      const student = await this.studentModel.findById(data.studentId).select('campusId').lean();
      if ((student as any)?.campusId) {
        try { return new Types.ObjectId((student as any).campusId); } catch { /* campusId stored as non-ObjectId string on some legacy records */ }
      }
    }
    return null;
  }

  async recordPayment(invoiceId: string, schoolSlug: string, paymentData: any) {
    const invoice = await this.invoiceModel.findOne({ _id: invoiceId, schoolSlug, isDeleted: { $ne: true } });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.status === 'paid') throw new BadRequestException('Invoice already paid');

    // Duplicate-submission guard: a double-click or a retried request (slow
    // network, accidental double-tap on the "Record Payment" button) used to
    // create two separate Payment documents for the same invoice/amount and
    // double-increment paidAmount, with nothing downstream able to tell them
    // apart. An identical, non-refunded payment on this invoice recorded in
    // the last 10 seconds is almost certainly that, not a genuine second
    // instalment - genuine instalments of the same amount still go through
    // fine once that short window has passed.
    const tenSecondsAgo = new Date(Date.now() - 10_000);
    const recentDuplicate = await this.paymentModel.findOne({
      invoiceId: invoice._id,
      schoolSlug,
      amount: paymentData.amount,
      isRefunded: { $ne: true },
      createdAt: { $gte: tenSecondsAgo },
    });
    if (recentDuplicate) {
      throw new BadRequestException('An identical payment was just recorded for this invoice - please check Collected Fee before submitting again.');
    }

    const payment = new this.paymentModel({
      ...paymentData,
      invoiceId: invoice._id,
      invoiceNumber: invoice.invoiceNumber,
      studentId: invoice.studentId,
      studentName: invoice.studentName,
      paymentDate: new Date(paymentData.paymentDate || Date.now()),
      schoolSlug,
    });

    // Phase 6 — denormalize the BankAccount name (same convention as
    // costCenterName/partnerName) when a specific bank account was
    // provided, so Bank Reconciliation and the receipt UI can display it
    // without a populate. No-op (and no behavior change) when
    // bankAccountId is unset, which is the pre-Phase-6 default.
    if (payment.bankAccountId) {
      const acc = await this.bankModel.findOne({ _id: payment.bankAccountId, schoolSlug });
      if (acc) payment.bankAccountName = `${acc.bankName} — ${acc.accountTitle}`;
    }

    // Phase 5 — multi-currency realized FX: payment currency is assumed to
    // match the invoice's currency (no cross-currency splitting). If the
    // invoice is in a foreign currency, resolve the rate AT PAYMENT DATE
    // (which may differ from the invoice's booked rate) and compute the
    // difference so postFeePaymentJournal can post it as a realized
    // gain/loss and keep the entry balanced. No-op when the invoice has no
    // currencyCode (the default) — cashBaseAmount/arBaseAmount/fxDifference
    // all stay undefined/0, matching pre-Phase-5 behavior exactly.
    //
    // Worked example: invoice booked at rate 280 (PKR per USD) for a
    // $1,000 balance; payment settles the full $1,000 at rate 285.
    //   arBaseAmount   = 1000 * 280 = 280,000  (clears AR at the booked rate)
    //   cashBaseAmount = 1000 * 285 = 285,000  (actual cash received)
    //   fxDifference   = 285,000 - 280,000 = +5,000 (a realized GAIN — the
    //     receivable turned out to be worth more base currency)
    //   Entry: Dr Cash 285,000 / Cr AR 280,000 / Cr FX Gain 5,000 — balances.
    let cashBaseAmount: number | undefined;
    let arBaseAmount: number | undefined;
    let fxDifference = 0;
    const baseCurrency = await this.getBaseCurrencyCode(schoolSlug);
    if (invoice.currencyCode && invoice.currencyCode !== baseCurrency) {
      const invoiceRate = invoice.exchangeRate || 1;
      const paymentRate = await this.getRateOn(schoolSlug, invoice.currencyCode, payment.paymentDate);
      const diff = this.computeFxDifference(paymentData.amount, invoiceRate, paymentRate);
      arBaseAmount = diff.baseAtOriginalRate;
      cashBaseAmount = diff.baseAtNewRate;
      fxDifference = diff.fxDifference;
      payment.currencyCode = invoice.currencyCode;
      payment.exchangeRate = paymentRate;
      payment.baseCurrencyAmount = cashBaseAmount;
    }
    await payment.save();

    const newPaid = (invoice.paidAmount || 0) + paymentData.amount;
    const newBalance = invoice.totalAmount - newPaid;
    const newStatus = newBalance <= 0 ? 'paid' : 'partial';

    await this.invoiceModel.findByIdAndUpdate(invoiceId, {
      $set: { paidAmount: newPaid, balanceDue: Math.max(0, newBalance), status: newStatus },
    });

    await this.postFeePaymentJournal(schoolSlug, invoice, payment, { cashBaseAmount, arBaseAmount, fxDifference });
    return payment;
  }

  async getPayments(schoolSlug: string) {
    return this.paymentModel.find({ schoolSlug }).sort({ paymentDate: -1 }).limit(100);
  }

  /** Narrow, additive edit for an already-generated invoice/challan. This
   * deliberately does NOT let a caller rewrite the original fee-matched
   * line items (those came out of the fee-matching engine and must stay
   * auditable) - it only allows (a) extending/changing the due date and
   * (b) appending a signed manual adjustment line (late-fee waiver,
   * correction, etc) using the same `items` shape every other line uses,
   * with `feeStructureId: null` / `feeHead: 'adjustment'` marking it as
   * manually added rather than fee-matched. A fully `paid` invoice is
   * financial history at that point (like every other posted record in
   * this app) and can never be mutated here - same guard as recordPayment. */
  async updateInvoice(invoiceId: string, schoolSlug: string, data: {
    dueDate?: string | Date; adjustment?: { description: string; amount: number; reason?: string };
    updatedBy?: string;
  }) {
    const invoice = await this.invoiceModel.findOne({ _id: invoiceId, schoolSlug, isDeleted: { $ne: true } });
    if (!invoice) throw new NotFoundException('Invoice not found');
    if (invoice.status === 'paid') throw new BadRequestException('Cannot edit a fully paid invoice');

    if (data.dueDate) {
      invoice.dueDate = new Date(data.dueDate);
    }

    if (data.adjustment) {
      try {
        invoice.items.push(buildAdjustmentLine(data.adjustment) as any);
      } catch (e: any) {
        throw new BadRequestException(e.message);
      }

      const totals = recomputeInvoiceTotals(invoice.items as any[], invoice.totalTax || 0, invoice.paidAmount || 0);
      invoice.subtotal = totals.subtotal;
      invoice.totalDiscount = totals.totalDiscount;
      invoice.totalAmount = totals.totalAmount;
      invoice.balanceDue = totals.balanceDue;
      if (totals.status) invoice.status = totals.status;
    }

    await invoice.save();
    return invoice;
  }

  // ── Expenses ─────────────────────────────────────────────
  async getExpenses(schoolSlug: string, query: any, requestingUser?: ScopedUser) {
    const { page = 1, limit = 20, status, category, academicYear, from, to, campusId } = query;
    const { skip } = paged(page, limit);
    const filter: any = { schoolSlug };
    const effectiveCampusId = requestingUser ? resolveCampusScope(requestingUser, campusId) : campusId;
    // Campus-/department-scoped roles only see expenses explicitly
    // tagged with their own campus - an expense with no campusId at all
    // (e.g. a central/school-wide bill) won't show for them, since we
    // can't confirm it belongs to their campus. Institution/platform
    // roles are unaffected and still see every expense.
    if (effectiveCampusId) filter.campusId = effectiveCampusId;
    if (status) filter.status = status;
    if (category) filter.category = category;
    if (academicYear) filter.academicYear = academicYear;
    if (from || to) { filter.date = {}; if (from) filter.date.$gte = new Date(from); if (to) filter.date.$lte = new Date(to); }
    const [data, total] = await Promise.all([
      this.expenseModel.find(filter).sort({ date: -1 }).skip(skip).limit(limit),
      this.expenseModel.countDocuments(filter),
    ]);
    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  async createExpense(data: any) {
    const schoolSlug = data.schoolSlug;

    // Three-way-match upgrade: resolve the Vendor master record when one was
    // selected, so vendorName/taxId-bearing fields are always sourced from
    // the vendor, not re-typed — same convention as createVendorBill.
    let vendor: any = null;
    if (data.vendorId) {
      vendor = await this.vendorModel.findOne({ _id: data.vendorId, schoolSlug });
      if (!vendor) throw new NotFoundException('Vendor not found');
    }

    // Duplicate-payment guard — the same vendor can't submit the same
    // invoice number twice. Checked explicitly (rather than only relying on
    // the schema's unique index) so the error is a clear BadRequestException
    // instead of a raw duplicate-key error. Only applies when both a vendor
    // and an invoice number were actually given.
    if (data.vendorId && data.invoiceNumber) {
      const dup = await this.expenseModel.findOne({ schoolSlug, vendorId: data.vendorId, invoiceNumber: data.invoiceNumber });
      if (dup) {
        throw new BadRequestException(
          `Invoice ${data.invoiceNumber} has already been recorded for this vendor (expense ${dup.expenseNo}) — check you're not entering it twice.`,
        );
      }
    }

    const date = new Date(data.date || data.expenseDate || Date.now());

    // Due Date auto-calculation from Payment Terms — same convention as
    // createVendorBill: an explicit dueDate always wins; otherwise resolve
    // dueDays from the chosen term (falling back to the vendor's own default
    // term when the invoice didn't pick one) and add it to the invoice date.
    let dueDate = data.dueDate ? new Date(data.dueDate) : null;
    let paymentTermName = data.paymentTermName;
    const termId = data.paymentTermId || vendor?.paymentTermId;
    if (termId) {
      const term = await this.paymentTermModel.findOne({ _id: termId, schoolSlug });
      if (term) {
        paymentTermName = term.name;
        if (!dueDate) {
          dueDate = new Date(date);
          dueDate.setDate(dueDate.getDate() + (term.dueDays || 0));
        }
      }
    }

    // Withholding tax preview — computed up front (from the vendor's
    // WithholdingTaxCategory, same rate convention as recordVendorPayment)
    // purely for display on the invoice/approval screen. The actual journal
    // split only happens at pay time in postExpensePaidJournal, matching how
    // the formal Vendor Bill flow withholds at payment, not at bill time.
    let withholdingAmount = 0;
    const withholdingCategoryId = data.withholdingCategoryId || vendor?.withholdingCategoryId;
    if (withholdingCategoryId && data.amount) {
      const category = await this.withholdingCategoryModel.findOne({ _id: withholdingCategoryId, schoolSlug, isActive: true });
      if (category) {
        withholdingAmount = Math.round(Number(data.amount) * (category.rate || 0)) / 100;
        withholdingAmount = Math.min(withholdingAmount, Number(data.amount));
      }
    }

    const exp = new this.expenseModel({
      ...data,
      title: data.title || data.description || 'Expense',
      date,
      paidTo: data.paidTo || vendor?.name || data.vendorName,
      vendorName: vendor?.name || data.vendorName || data.paidTo,
      vendorId: vendor?._id || null,
      paymentTermId: termId || null,
      paymentTermName,
      dueDate,
      withholdingCategoryId: withholdingCategoryId || null,
      withholdingAmount,
      // Status is driven by the Submit → Approve → Pay workflow, not freely
      // settable from the create form — always starts at 'submitted'
      // regardless of what the caller sends.
      status: 'submitted',
    });
    // Phase 6 — see recordPayment's identical note on bankAccountName denorm.
    if (exp.bankAccountId) {
      const acc = await this.bankModel.findOne({ _id: exp.bankAccountId, schoolSlug });
      if (acc) exp.bankAccountName = `${acc.bankName} — ${acc.accountTitle}`;
    }
    // Denormalize costCenterName from the selected Cost Center up front, so
    // the expense carries a real, resolvable cost-center tag from creation
    // — not just once it's marked Paid — matching the Budget side's own
    // convention of denormalizing a CostCenter's name onto the record that
    // references it.
    if (exp.costCenterId) {
      const cc = await this.costCenterModel.findOne({ _id: exp.costCenterId, schoolSlug });
      if (cc) exp.costCenterName = cc.name;
    }
    return exp.save();
  }

  // Edits an expense's cost-center/department/campus tagging (and a small
  // set of other correctable fields) after creation — covers backfilling
  // expenses recorded before this field existed, without needing a heavy
  // migration tool. Re-posts the paid journal if the expense was already
  // paid, so the ledger's costCenterName tag (and thus budget actuals)
  // reflects the correction instead of staying stuck on the old value.
  async updateExpense(id: string, schoolSlug: string, data: any) {
    const update: any = {};
    for (const key of [
      'costCenterId', 'costCenterName', 'departmentId', 'campusId', 'category', 'description', 'vendorName', 'paidTo',
      'invoiceNumber', 'paymentTermId', 'paymentTermName', 'dueDate', 'attachmentUrl',
      'purchaseOrderId', 'poNumber', 'grnId', 'grnNumber',
    ]) {
      if (data[key] !== undefined) update[key] = data[key];
    }
    if (update.costCenterId) {
      const cc = await this.costCenterModel.findOne({ _id: update.costCenterId, schoolSlug });
      if (cc) update.costCenterName = cc.name;
    }
    const expense = await this.expenseModel.findOneAndUpdate(
      { _id: id, schoolSlug },
      { $set: update },
      { new: true },
    );
    if (expense && expense.status === 'paid') {
      // Re-tag the already-posted journal lines for this expense so a
      // cost-center correction retroactively fixes budget actuals, rather
      // than silently leaving the old (wrong/missing) tag on the ledger.
      const costCenterName = expense.costCenterName || expense.departmentId || expense.campusId;
      await this.journalModel.updateMany(
        { schoolSlug, sourceType: 'expense', sourceId: String(expense._id) },
        { $set: { 'lines.$[].costCenterName': costCenterName } },
      );
    }
    return expense;
  }

  async approveExpense(id: string, schoolSlug: string, approvedBy: string) {
    return this.expenseModel.findOneAndUpdate(
      { _id: id, schoolSlug },
      { $set: { status: 'approved', approvedBy, approvedDate: new Date() } },
      { new: true },
    );
  }

  async markExpensePaid(id: string, schoolSlug: string, data: any) {
    const expense = await this.expenseModel.findOneAndUpdate(
      { _id: id, schoolSlug },
      { $set: { status: 'paid', paidBy: data.paidBy, paymentMethod: data.paymentMethod, receiptNumber: data.receiptNumber } },
      { new: true },
    );
    if (expense) await this.postExpensePaidJournal(schoolSlug, expense);
    return expense;
  }

  // ── Budgets ──────────────────────────────────────────────
  async getBudgets(schoolSlug: string, academicYear?: string, requestingUser?: ScopedUser) {
    const filter: any = { schoolSlug };
    if (academicYear) filter.academicYear = academicYear;
    if (requestingUser) {
      const effectiveCampusId = resolveCampusScope(requestingUser, undefined);
      if (effectiveCampusId) filter.campusId = effectiveCampusId;
    }
    return this.budgetModel.find(filter).sort({ createdAt: -1 });
  }

  async createBudget(data: any) {
    const total = (data.lines || []).reduce((a: number, l: any) => a + l.allocatedAmount, 0);
    const budget = new this.budgetModel({ ...data, totalAllocated: total });
    return budget.save();
  }

  async approveBudget(id: string, schoolSlug: string, approvedBy: string) {
    return this.budgetModel.findOneAndUpdate(
      { _id: id, schoolSlug },
      { $set: { status: 'approved', approvedBy } },
      { new: true },
    );
  }

  // Best-effort date range for budget-vs-actual: prefer the linked
  // FiscalYear (Phase 4 field) if the budget has one set; otherwise try to
  // derive a July–June range from the academicYear string ("2025-26") using
  // the same convention as getOrCreateFiscalYear. If academicYear doesn't
  // parse cleanly, fall back to no date filter at all — an unfiltered
  // (all-time) actuals number is more honest than a fabricated range that
  // doesn't reflect this school's real fiscal calendar.
  private async resolveBudgetDateRange(schoolSlug: string, budget: BudgetDocument): Promise<{ from?: string; to?: string }> {
    if (budget.fiscalYearId) {
      const fy = await this.fiscalYearModel.findOne({ _id: budget.fiscalYearId, schoolSlug });
      if (fy) return { from: fy.startDate.toISOString(), to: fy.endDate.toISOString() };
    }
    const m = /^(\d{4})-(\d{2})$/.exec(budget.academicYear || '');
    if (m) {
      const startYear = Number(m[1]);
      const from = new Date(startYear, 6, 1); // Jul 1
      const to = new Date(startYear + 1, 5, 30, 23, 59, 59); // Jun 30 next year
      return { from: from.toISOString(), to: to.toISOString() };
    }
    return {};
  }

  // Resolves the cost center a given budget line should be measured
  // against: the line's own costCenterId/costCenterName take priority (lets
  // a budget mix cost centers per line), falling back to the parent
  // Budget's departmentId/campusId (the pre-Phase-4 dimension) so old
  // budgets still produce a meaningful actual once Cost Centers exist.
  private async resolveBudgetLineCostCenterName(schoolSlug: string, budget: BudgetDocument, line: any): Promise<string | null> {
    if (line.costCenterId) {
      const cc = await this.costCenterModel.findOne({ _id: line.costCenterId, schoolSlug });
      if (cc) return cc.name;
    }
    if (line.costCenterName) {
      const cc = await this.resolveCostCenterByName(schoolSlug, line.costCenterName);
      if (cc) return cc.name;
      return line.costCenterName; // no CostCenter record matches, but still report the intended name
    }
    const fallbackName = budget.departmentId || budget.campusId;
    if (fallbackName) {
      const cc = await this.resolveCostCenterByName(schoolSlug, fallbackName);
      if (cc) return cc.name;
      return fallbackName;
    }
    return null;
  }

  // Core budget-vs-actual computation shared by getBudgetVsActual (per
  // budget, line-level detail), getBudgetSummaryAcrossAll (portfolio totals
  // only), and ProcurementReportsService's Budget vs Actual report (which
  // reuses this directly rather than re-deriving "actual" from a free-text
  // PurchaseOrder.category match against Budget.lines[].category — those
  // two taxonomies are independently free-text and were never guaranteed to
  // agree, so matching by real Cost Center against posted ledger data, the
  // actual source of truth below, is what closes that gap). Public so it can
  // be called cross-module; overrideRange lets a caller (e.g. a report's
  // explicit from/to filter) take precedence over the budget's own resolved
  // academic-year/fiscal-year range.
  async computeBudgetVsActual(schoolSlug: string, budget: BudgetDocument, overrideRange?: { from?: string; to?: string }) {
    const resolved = await this.resolveBudgetDateRange(schoolSlug, budget);
    const from = overrideRange?.from || resolved.from;
    const to = overrideRange?.to || resolved.to;
    // getCostCenterReport aggregates real posted journal lines grouped by
    // costCenterName — this IS the "actual spend" source of truth, never a
    // placeholder/estimated figure.
    const actualsByCostCenter = await this.getCostCenterReport(schoolSlug, from, to);
    const actualsMap = new Map(actualsByCostCenter.map((a: any) => [a.costCenterName, a.net]));

    const lines = await Promise.all((budget.lines || []).map(async (line: any) => {
      const costCenterName = await this.resolveBudgetLineCostCenterName(schoolSlug, budget, line);
      const actualAmount = costCenterName && actualsMap.has(costCenterName) ? actualsMap.get(costCenterName) : 0;
      const allocatedAmount = line.allocatedAmount || 0;
      const variance = allocatedAmount - actualAmount;
      const utilizationPct = allocatedAmount > 0 ? Math.round((actualAmount / allocatedAmount) * 1000) / 10 : (actualAmount > 0 ? null : 0);
      return {
        category: line.category,
        costCenterName: costCenterName || 'Unassigned',
        allocatedAmount,
        actualAmount,
        variance,
        utilizationPct,
      };
    }));

    const totalAllocated = lines.reduce((a, l) => a + l.allocatedAmount, 0);
    const totalActual = lines.reduce((a, l) => a + l.actualAmount, 0);
    const totalVariance = totalAllocated - totalActual;
    const totalUtilizationPct = totalAllocated > 0 ? Math.round((totalActual / totalAllocated) * 1000) / 10 : (totalActual > 0 ? null : 0);

    return { from, to, lines, totalAllocated, totalActual, totalVariance, totalUtilizationPct };
  }

  // Spend-health, distinct from the budget's lifecycle status
  // (draft/approved/active/closed): tells an admin scanning the Budgets vs
  // Actuals table whether a budget is on track to its OWN allocation,
  // independent of whether it's even approved yet. null utilizationPct
  // (line has actual spend but $0 allocated) is treated as over_budget —
  // any allocated spend against an unallocated line is, by definition, over.
  private budgetHealthStatus(utilizationPct: number | null): 'on_track' | 'near_limit' | 'over_budget' {
    if (utilizationPct === null) return 'over_budget';
    if (utilizationPct > 100) return 'over_budget';
    if (utilizationPct >= 80) return 'near_limit';
    return 'on_track';
  }

  async getBudgetVsActual(schoolSlug: string, budgetId: string) {
    const budget = await this.budgetModel.findOne({ _id: budgetId, schoolSlug });
    if (!budget) throw new NotFoundException('Budget not found');
    const result = await this.computeBudgetVsActual(schoolSlug, budget);
    return {
      budgetId: budget._id,
      budgetName: budget.name,
      academicYear: budget.academicYear,
      status: budget.status,
      healthStatus: this.budgetHealthStatus(result.totalUtilizationPct),
      ...result,
    };
  }

  // Drill-down for a single budget's "actual" figure: the real posted
  // ledger lines (expense-type legs only, matching getCostCenterReport's
  // own account-type filter) that are summed into it, within its resolved
  // period. This is what makes the cost-center matching mechanism legible
  // to a school admin instead of an opaque number.
  async getBudgetTransactions(schoolSlug: string, budgetId: string) {
    const budget = await this.budgetModel.findOne({ _id: budgetId, schoolSlug });
    if (!budget) throw new NotFoundException('Budget not found');
    const { from, to } = await this.resolveBudgetDateRange(schoolSlug, budget);
    const costCenterNames = new Set<string>();
    for (const line of budget.lines || []) {
      const name = await this.resolveBudgetLineCostCenterName(schoolSlug, budget, line);
      if (name) costCenterNames.add(name);
    }
    if (!costCenterNames.size) return [];

    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);
    const entries = await this.journalModel.find({
      schoolSlug,
      status: 'posted',
      'lines.costCenterName': { $in: Array.from(costCenterNames) },
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}),
    }).sort({ date: -1 }).lean();

    const accounts = await this.coaModel.find({ schoolSlug }, { code: 1, type: 1 }).lean();
    const typeByCode = new Map(accounts.map((a: any) => [a.code, a.type]));

    const rows: any[] = [];
    for (const entry of entries as any[]) {
      for (const line of entry.lines || []) {
        if (!line.costCenterName || !costCenterNames.has(line.costCenterName)) continue;
        if (typeByCode.get(line.accountCode) !== 'expense') continue; // only the spend leg, matching getCostCenterReport
        rows.push({
          date: entry.date,
          description: entry.narration,
          costCenterName: line.costCenterName,
          amount: line.debit - line.credit,
          paidTo: line.partnerName || null,
          sourceType: entry.sourceType,
          sourceId: entry.sourceId,
          reference: entry.reference,
        });
      }
    }
    return rows;
  }

  // Portfolio view: one row per budget with allocated/actual/variance/
  // utilization%. Deliberately a straightforward loop over computeBudgetVsActual
  // rather than a single mega-aggregation pipeline — budgets are a small-N
  // collection per school, so clarity wins over a premature optimization.
  async getBudgetSummaryAcrossAll(schoolSlug: string, academicYear?: string) {
    const filter: any = { schoolSlug };
    if (academicYear) filter.academicYear = academicYear;
    else filter.status = { $in: ['approved', 'active'] };
    const budgets = await this.budgetModel.find(filter).sort({ createdAt: -1 });

    const rows = await Promise.all(budgets.map(async (budget) => {
      const result = await this.computeBudgetVsActual(schoolSlug, budget);
      return {
        budgetId: budget._id,
        budgetName: budget.name,
        academicYear: budget.academicYear,
        status: budget.status,
        healthStatus: this.budgetHealthStatus(result.totalUtilizationPct),
        totalAllocated: result.totalAllocated,
        totalActual: result.totalActual,
        totalVariance: result.totalVariance,
        totalUtilizationPct: result.totalUtilizationPct,
      };
    }));
    return rows;
  }

  // ── Bank Accounts ────────────────────────────────────────
  async getBankAccounts(schoolSlug: string) {
    return this.bankModel.find({ schoolSlug, isActive: true }).sort({ isPrimary: -1, bankName: 1 });
  }

  async createBankAccount(data: any) {
    if (data.isPrimary) {
      await this.bankModel.updateMany({ schoolSlug: data.schoolSlug }, { $set: { isPrimary: false } });
    }
    const acc = new this.bankModel({
      ...data,
      // currentBalance must start equal to openingBalance, otherwise it silently
      // defaults to 0 and the UI's `currentBalance ?? openingBalance` fallback
      // never kicks in (0 is not null/undefined, so ?? short-circuits on it).
      currentBalance: data.openingBalance ?? 0,
    });
    return acc.save();
  }

  async updateBankBalance(id: string, schoolSlug: string, balance: number) {
    return this.bankModel.findOneAndUpdate(
      { _id: id, schoolSlug }, { $set: { currentBalance: balance } }, { new: true },
    );
  }

  // ============================================================
  // BANK RECONCILIATION (Phase 6) — bank statement import/entry, matching
  // against posted Cash/Bank journal lines, reconciliation status per line.
  // See schemas/bank-reconciliation.schema.ts for the sign convention and
  // schemas/ledger.schema.ts's JournalLine.bankAccountId for how a posted
  // line can (optionally) be traced back to a specific BankAccount.
  //
  // Matching model (Phase 6 first cut): ONE statement line can match MANY
  // journal-entry lines (a bank batching several small deposits into one
  // lump sum is common), so matchStatementLine accepts an array of
  // { journalEntryId, lineIndex }. It does NOT support the reverse — many
  // statement lines splitting one journal-entry line — which would need a
  // partial-match/remaining-amount concept; that's out of scope for this
  // phase and noted as a known simplification.
  // ============================================================

  private readonly BANK_GL_ACCOUNT_CODES = ['1000', '1100'];

  // Bulk-import: tags every inserted line with a fresh importBatchId so the
  // batch is identifiable (and, if a school imports the wrong file,
  // trivially "undo-able" by filtering on this id) as a group.
  async importBankStatementLines(schoolSlug: string, bankAccountId: string, lines: any[]) {
    const bankAccount = await this.bankModel.findOne({ _id: bankAccountId, schoolSlug });
    if (!bankAccount) throw new NotFoundException('Bank account not found');
    if (!Array.isArray(lines) || lines.length === 0) throw new BadRequestException('No statement lines to import');

    const importBatchId = new Types.ObjectId().toString();
    const docs = lines.map((l: any) => ({
      schoolSlug, bankAccountId, importBatchId,
      statementDate: new Date(l.statementDate),
      description: l.description,
      referenceNumber: l.referenceNumber,
      amount: Math.round(Number(l.amount || 0) * 100) / 100,
      runningBalance: l.runningBalance != null ? Number(l.runningBalance) : undefined,
      status: 'unmatched',
    }));
    const inserted = await this.statementLineModel.insertMany(docs);
    return { importBatchId, count: inserted.length, lines: inserted };
  }

  async getBankStatementLines(schoolSlug: string, bankAccountId: string, query: { status?: string; from?: string; to?: string } = {}) {
    const filter: any = { schoolSlug, bankAccountId };
    if (query.status) filter.status = query.status;
    if (query.from || query.to) {
      filter.statementDate = {};
      if (query.from) filter.statementDate.$gte = new Date(query.from);
      if (query.to) filter.statementDate.$lte = new Date(query.to);
    }
    return this.statementLineModel.find(filter).sort({ statementDate: -1, createdAt: -1 });
  }

  // The "book side" of reconciliation: posted journal-entry lines that hit
  // this bank account's GL account and haven't yet been used in a match.
  // Prefers the new JournalLine.bankAccountId link (Phase 6+ postings) but
  // falls back to matching on the generic 1000/1100 GL account code alone
  // for every posting made before this phase existed — otherwise no
  // historical bank activity would ever show up on this side of the screen.
  async getUnmatchedLedgerLines(schoolSlug: string, bankAccountId: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);

    const matchedLineKeys = await this.statementLineModel
      .find({ schoolSlug, bankAccountId, status: 'matched' })
      .select('matches')
      .lean();
    const usedKeys = new Set<string>();
    for (const sl of matchedLineKeys as any[]) {
      for (const m of sl.matches || []) usedKeys.add(`${m.entryId}:${m.lineIndex}`);
    }

    const entries = await this.journalModel.find({
      schoolSlug, status: 'posted',
      'lines.accountCode': { $in: this.BANK_GL_ACCOUNT_CODES },
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}),
    }).sort({ date: -1, createdAt: -1 }).lean();

    const rows: any[] = [];
    for (const e of entries as any[]) {
      e.lines.forEach((l: any, idx: number) => {
        if (!this.BANK_GL_ACCOUNT_CODES.includes(l.accountCode)) return;
        // A line explicitly tagged to a DIFFERENT bank account never belongs
        // on this account's reconciliation screen. A line with no tag at
        // all is ambiguous (could be any bank account) so it's shown as a
        // candidate on every bank account's screen until manually matched
        // or ignored — that's the accepted tradeoff of not requiring every
        // historical posting to carry a bankAccountId.
        if (l.bankAccountId && String(l.bankAccountId) !== String(bankAccountId)) return;
        if (usedKeys.has(`${e._id}:${idx}`)) return;
        rows.push({
          entryId: e._id, lineIndex: idx, entryNo: e.entryNo, date: e.date,
          narration: e.narration, reference: e.reference, sourceType: e.sourceType,
          accountCode: l.accountCode, debit: l.debit, credit: l.credit,
          amount: Math.round(((l.debit || 0) - (l.credit || 0)) * 100) / 100,
          partnerName: l.partnerName, isBankAccountTagged: !!l.bankAccountId,
        });
      });
    }
    return rows;
  }

  async matchStatementLine(
    schoolSlug: string, statementLineId: string,
    matches: { journalEntryId: string; lineIndex: number }[],
  ) {
    const statementLine = await this.statementLineModel.findOne({ _id: statementLineId, schoolSlug });
    if (!statementLine) throw new NotFoundException('Statement line not found');
    if (!Array.isArray(matches) || matches.length === 0) throw new BadRequestException('At least one journal line to match against is required');

    const resolvedMatches: any[] = [];
    let matchedTotal = 0;
    for (const m of matches) {
      const entry = await this.journalModel.findOne({ _id: m.journalEntryId, schoolSlug }).lean();
      if (!entry) throw new NotFoundException(`Journal entry ${m.journalEntryId} not found`);
      const line = (entry as any).lines?.[m.lineIndex];
      if (!line) throw new NotFoundException(`Line index ${m.lineIndex} not found on entry ${(entry as any).entryNo}`);
      const amount = Math.round(((line.debit || 0) - (line.credit || 0)) * 100) / 100;
      matchedTotal += amount;
      resolvedMatches.push({
        entryId: entry._id, lineIndex: m.lineIndex, entryNo: (entry as any).entryNo,
        narration: (entry as any).narration, date: (entry as any).date, amount,
      });
    }

    // Amounts sometimes legitimately won't line up exactly (a bank lumping
    // several small deposits into one statement line, timing differences,
    // etc.) — flagged as a warning rather than blocked, per Phase 6 scope.
    const statementAmountAbs = Math.abs(statementLine.amount);
    const matchedTotalAbs = Math.abs(matchedTotal);
    const amountMismatchWarning = Math.abs(statementAmountAbs - matchedTotalAbs) > 0.01
      ? `Statement amount (${statementLine.amount}) does not exactly match the total of matched journal line(s) (${matchedTotal}).`
      : null;

    statementLine.status = 'matched';
    statementLine.matches = resolvedMatches;
    await statementLine.save();

    return { statementLine, amountMismatchWarning };
  }

  async unmatchStatementLine(schoolSlug: string, statementLineId: string) {
    return this.statementLineModel.findOneAndUpdate(
      { _id: statementLineId, schoolSlug },
      { $set: { status: 'unmatched', matches: [] } },
      { new: true },
    );
  }

  async ignoreStatementLine(schoolSlug: string, statementLineId: string) {
    return this.statementLineModel.findOneAndUpdate(
      { _id: statementLineId, schoolSlug },
      { $set: { status: 'ignored' } },
      { new: true },
    );
  }

  // Statement balance: the latest statement line's own runningBalance if
  // one was supplied (the most authoritative source — it's what the bank
  // itself reported), else falls back to a straight sum of every imported
  // line's amount for this account. Book balance: sum of posted journal
  // debits/credits hitting this account's GL code(s), i.e. the same
  // "asset increases on debit" logic getGeneralLedger already uses.
  async getReconciliationSummary(schoolSlug: string, bankAccountId: string) {
    const bankAccount = await this.bankModel.findOne({ _id: bankAccountId, schoolSlug });
    if (!bankAccount) throw new NotFoundException('Bank account not found');

    const [latestLine, allLines, ledgerAgg] = await Promise.all([
      this.statementLineModel.findOne({ schoolSlug, bankAccountId }).sort({ statementDate: -1, createdAt: -1 }),
      this.statementLineModel.find({ schoolSlug, bankAccountId }).lean(),
      this.journalModel.aggregate([
        { $match: { schoolSlug, status: 'posted', 'lines.accountCode': { $in: this.BANK_GL_ACCOUNT_CODES } } },
        { $unwind: '$lines' },
        { $match: { 'lines.accountCode': { $in: this.BANK_GL_ACCOUNT_CODES }, $or: [{ 'lines.bankAccountId': new Types.ObjectId(bankAccountId) }, { 'lines.bankAccountId': null }] } },
        { $group: { _id: null, debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } },
      ]),
    ]);

    const statementBalance = latestLine?.runningBalance != null
      ? latestLine.runningBalance
      : Math.round(allLines.reduce((s: number, l: any) => s + l.amount, 0) * 100) / 100;

    const ledgerTotals = ledgerAgg[0] || { debit: 0, credit: 0 };
    const bookBalance = Math.round(((bankAccount.openingBalance || 0) + ledgerTotals.debit - ledgerTotals.credit) * 100) / 100;

    const unmatchedStatementLines = allLines.filter((l: any) => l.status === 'unmatched');
    const unmatchedLedgerLines = await this.getUnmatchedLedgerLines(schoolSlug, bankAccountId);

    const difference = Math.round((statementBalance - bookBalance) * 100) / 100;

    return {
      bankAccountId, bankName: bankAccount.bankName, accountTitle: bankAccount.accountTitle,
      statementBalance, bookBalance, difference,
      isBalanced: Math.abs(difference) < 0.01 && unmatchedStatementLines.length === 0 && unmatchedLedgerLines.length === 0,
      unmatchedStatementCount: unmatchedStatementLines.length,
      unmatchedStatementTotal: Math.round(unmatchedStatementLines.reduce((s: number, l: any) => s + l.amount, 0) * 100) / 100,
      unmatchedLedgerCount: unmatchedLedgerLines.length,
      unmatchedLedgerTotal: Math.round(unmatchedLedgerLines.reduce((s: number, l: any) => s + l.amount, 0) * 100) / 100,
    };
  }

  // ── Reconciliation Sessions ("close out the month") ──────
  async startReconciliation(schoolSlug: string, bankAccountId: string, periodEnd: string) {
    const summary = await this.getReconciliationSummary(schoolSlug, bankAccountId);
    return this.reconciliationModel.create({
      schoolSlug, bankAccountId, periodEnd: new Date(periodEnd),
      statementEndingBalance: summary.statementBalance,
      bookEndingBalance: summary.bookBalance,
      difference: summary.difference,
      status: 'in_progress',
    });
  }

  async getReconciliations(schoolSlug: string, bankAccountId?: string) {
    const filter: any = { schoolSlug };
    if (bankAccountId) filter.bankAccountId = bankAccountId;
    return this.reconciliationModel.find(filter).sort({ periodEnd: -1 });
  }

  async completeReconciliation(schoolSlug: string, id: string, completedBy: string) {
    const recon = await this.reconciliationModel.findOne({ _id: id, schoolSlug });
    if (!recon) throw new NotFoundException('Reconciliation session not found');
    // Re-snapshot the balances at completion time rather than trusting the
    // (possibly stale) figures captured when the session was started.
    const summary = await this.getReconciliationSummary(schoolSlug, String(recon.bankAccountId));
    recon.statementEndingBalance = summary.statementBalance;
    recon.bookEndingBalance = summary.bookBalance;
    recon.difference = summary.difference;
    recon.status = 'completed';
    recon.completedBy = completedBy;
    recon.completedAt = new Date();
    return recon.save();
  }

  // ── Reports ──────────────────────────────────────────────
  async getIncomeStatement(schoolSlug: string, academicYear: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);

    const [revenue, expenses] = await Promise.all([
      this.paymentModel.aggregate([
        { $match: { schoolSlug, isRefunded: { $ne: true }, ...(Object.keys(dateFilter).length ? { paymentDate: dateFilter } : {}) } },
        { $group: { _id: null, total: { $sum: '$amount' } } },
      ]),
      this.expenseModel.aggregate([
        { $match: { schoolSlug, academicYear, status: 'paid', ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) } },
        { $group: { _id: '$category', total: { $sum: '$amount' } } },
        { $sort: { total: -1 } },
      ]),
    ]);

    const totalRevenue = revenue[0]?.total || 0;
    const totalExpenses = expenses.reduce((a: number, e: any) => a + e.total, 0);

    return {
      totalRevenue, totalExpenses,
      netIncome: totalRevenue - totalExpenses,
      expenseBreakdown: expenses,
    };
  }

  // ============================================================
  // REPORT — Fee Revenue by Batch (Grade+Section, e.g. "Grade 3-Boys")
  // ============================================================
  // Matches the school's own reference "Fee Revenue Report" format: one row
  // per batch with a Male/Female headcount split, one column per fee head
  // actually billed this month (dynamic - not a fixed Annual/Registration/
  // Tuition set, since that's specific to this school's own fee heads), and
  // Total Revenue/Paid/Remaining. "Batch" isn't a stored entity anywhere in
  // this codebase (grepped) - it's Invoice.grade + Invoice.section, the same
  // fields the fee-challan/voucher PDF already bills against, falling back
  // to the student's own currentGrade/currentSection exactly like
  // buildChallanData does for a challan missing those (older invoices).
  async getFeeRevenueByBatchReport(schoolSlug: string, params: {
    month: string; academicYear: string; campus?: string;
  }) {
    const { month, academicYear, campus } = params;
    if (!month) throw new BadRequestException('month is required (e.g. 2026-08)');
    if (!academicYear) throw new BadRequestException('academicYear is required');

    const match: any = { schoolSlug, month, academicYear, isDeleted: { $ne: true } };
    if (campus) match.campus = campus;

    const basePipeline: any[] = [
      { $match: match },
      { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
      { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
      { $addFields: {
        batchGrade: { $ifNull: ['$grade', { $ifNull: ['$student.currentGrade', 'Unassigned'] }] },
        batchSection: { $ifNull: ['$section', { $ifNull: ['$student.currentSection', ''] }] },
        gender: '$student.gender',
      } },
    ];

    const [batchSummary, feeHeadRows, grades] = await Promise.all([
      this.invoiceModel.aggregate([
        ...basePipeline,
        { $group: {
          _id: { grade: '$batchGrade', section: '$batchSection' },
          maleCount: { $sum: { $cond: [{ $eq: ['$gender', 'male'] }, 1, 0] } },
          femaleCount: { $sum: { $cond: [{ $eq: ['$gender', 'female'] }, 1, 0] } },
          totalRevenue: { $sum: '$totalAmount' },
          totalPaid: { $sum: '$paidAmount' },
          totalRemaining: { $sum: '$balanceDue' },
          studentsWithBalance: { $sum: { $cond: [{ $gt: ['$balanceDue', 0] }, 1, 0] } },
        } },
      ]),
      this.invoiceModel.aggregate([
        ...basePipeline,
        { $unwind: '$items' },
        { $group: {
          _id: { grade: '$batchGrade', section: '$batchSection', feeHead: { $ifNull: ['$items.feeHead', '$items.description'] } },
          amount: { $sum: { $ifNull: ['$items.netAmount', '$items.amount'] } },
        } },
      ]),
      this.gradeModel.find({ schoolSlug }, { name: 1, displayOrder: 1 }).lean(),
    ]);

    const displayOrderByGrade = new Map(grades.map((g: any) => [g.name, g.displayOrder ?? 999]));
    const feeHeads = Array.from(new Set(feeHeadRows.map((r: any) => r._id.feeHead))).sort();

    const batchKey = (grade: string, section: string) => `${grade}::${section}`;
    const byFeeHeadByBatch = new Map<string, Record<string, number>>();
    for (const r of feeHeadRows as any[]) {
      const key = batchKey(r._id.grade, r._id.section);
      if (!byFeeHeadByBatch.has(key)) byFeeHeadByBatch.set(key, {});
      byFeeHeadByBatch.get(key)![r._id.feeHead] = r.amount;
    }

    const rows = (batchSummary as any[])
      .map((b: any) => {
        const grade = b._id.grade || 'Unassigned';
        const section = b._id.section || '';
        const batchTitle = section ? `${grade}-${section}` : grade;
        const collectionPct = b.totalRevenue > 0 ? Math.round((b.totalPaid / b.totalRevenue) * 1000) / 10 : 0;
        return {
          batchTitle, grade, section,
          maleCount: b.maleCount, femaleCount: b.femaleCount, totalStudents: b.maleCount + b.femaleCount,
          byFeeHead: byFeeHeadByBatch.get(batchKey(grade, section)) || {},
          totalRevenue: b.totalRevenue, totalPaid: b.totalPaid, totalRemaining: b.totalRemaining,
          collectionPct, studentsWithBalance: b.studentsWithBalance,
        };
      })
      .sort((a, b) => {
        const orderDiff = (displayOrderByGrade.get(a.grade) ?? 999) - (displayOrderByGrade.get(b.grade) ?? 999);
        return orderDiff !== 0 ? orderDiff : a.section.localeCompare(b.section);
      });

    const totals = rows.reduce((acc, r) => {
      acc.maleCount += r.maleCount; acc.femaleCount += r.femaleCount; acc.totalStudents += r.totalStudents;
      acc.totalRevenue += r.totalRevenue; acc.totalPaid += r.totalPaid; acc.totalRemaining += r.totalRemaining;
      acc.studentsWithBalance += r.studentsWithBalance;
      for (const fh of feeHeads) acc.byFeeHead[fh] = (acc.byFeeHead[fh] || 0) + (r.byFeeHead[fh] || 0);
      return acc;
    }, { maleCount: 0, femaleCount: 0, totalStudents: 0, totalRevenue: 0, totalPaid: 0, totalRemaining: 0, studentsWithBalance: 0, byFeeHead: {} as Record<string, number> });
    const collectionPct = totals.totalRevenue > 0 ? Math.round((totals.totalPaid / totals.totalRevenue) * 1000) / 10 : 0;

    return { month, academicYear, campus: campus || null, feeHeads, rows, totals: { ...totals, collectionPct } };
  }

  async getFeeCollection(schoolSlug: string, month: string) {
    const [collected, outstanding, byGrade] = await Promise.all([
      this.invoiceModel.aggregate([
        { $match: { schoolSlug, month, isDeleted: { $ne: true } } },
        { $group: { _id: '$status', count: { $sum: 1 }, total: { $sum: '$totalAmount' } } },
      ]),
      this.invoiceModel.aggregate([
        { $match: { schoolSlug, month, status: { $in: ['sent', 'partial', 'overdue'] }, isDeleted: { $ne: true } } },
        { $group: { _id: null, total: { $sum: '$balanceDue' } } },
      ]),
      this.invoiceModel.aggregate([
        { $match: { schoolSlug, month, isDeleted: { $ne: true } } },
        { $group: { _id: '$grade', invoiced: { $sum: '$totalAmount' }, collected: { $sum: '$paidAmount' } } },
        { $sort: { _id: 1 } },
      ]),
    ]);

    return { collected, outstanding: outstanding[0]?.total || 0, byGrade };
  }

  // ============================================================
  // REPORTS — Collection & Outstanding
  // ============================================================

  async getCollectionReport(schoolSlug: string, params: {
    groupBy: string; from?: string; to?: string; month?: string;
    grade?: string; academicYear?: string;
  }) {
    const { groupBy, from, to, month, grade, academicYear } = params;

    // A payment voided via reversePayment() (isRefunded: true) must not keep
    // showing up as "collected" in any of this report's groupings forever —
    // it was previously included unconditionally here.
    const paymentMatch: any = { schoolSlug, isRefunded: { $ne: true } };
    if (from || to) {
      paymentMatch.paymentDate = {};
      if (from) paymentMatch.paymentDate.$gte = new Date(from);
      if (to) paymentMatch.paymentDate.$lte = new Date(to);
    }

    const invoiceMatch: any = { schoolSlug, isDeleted: { $ne: true } };
    if (month) invoiceMatch.month = month;
    if (grade) invoiceMatch.grade = grade;
    if (academicYear) invoiceMatch.academicYear = academicYear;

    // Receipt-level projection shared by 'slip' and 'slipRange' - the
    // "all receipts" / Fee Receiving view. fatherName looks up the
    // specific father-relation guardian (falling back to whichever
    // guardian is on file first, same convention as the family/AR-aging
    // groupings' guardianName), and referenceNumber surfaces whichever of
    // chequeNumber/transactionId actually applies to this payment's
    // method (null for cash, where neither exists).
    const receiptProjection = {
      receiptNumber: 1, studentName: 1, invoiceNumber: 1, amount: 1,
      paymentMethod: 1, paymentDate: 1, collectedBy: 1,
      referenceNumber: { $ifNull: ['$chequeNumber', '$transactionId'] },
      fatherName: {
        $ifNull: [
          { $first: { $filter: { input: { $ifNull: ['$student.guardians', []] }, as: 'g', cond: { $eq: ['$$g.relation', 'father'] } } } },
          null,
        ],
      },
    };
    const resolveFatherName = (rows: any[]) => rows.map(r => ({
      ...r,
      fatherName: r.fatherName?.name || null,
    }));

    switch (groupBy) {
      case 'slip': {
        const rows = await this.paymentModel.aggregate([
          { $match: paymentMatch },
          { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
          { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
          { $project: receiptProjection },
          { $sort: { paymentDate: -1 } },
        ]);
        return resolveFatherName(rows);
      }

      case 'slipRange': {
        const { fromSlip, toSlip } = params as any;
        const rangeMatch: any = { ...paymentMatch };
        if (fromSlip && toSlip) {
          rangeMatch.receiptNumber = { $gte: fromSlip, $lte: toSlip };
        }
        const rows = await this.paymentModel.aggregate([
          { $match: rangeMatch },
          { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
          { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
          { $project: receiptProjection },
          { $sort: { receiptNumber: 1 } },
        ]);
        return resolveFatherName(rows);
      }

      case 'class': {
        return this.paymentModel.aggregate([
          { $match: paymentMatch },
          { $lookup: { from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'inv' } },
          { $unwind: { path: '$inv', preserveNullAndEmptyArrays: true } },
          { $group: {
            _id: { $ifNull: ['$inv.grade', 'Unknown'] },
            totalCollected: { $sum: '$amount' },
            paymentCount: { $sum: 1 },
          } },
          { $sort: { _id: 1 } },
        ]);
      }

      case 'month': {
        return this.paymentModel.aggregate([
          { $match: paymentMatch },
          { $project: {
            amount: 1,
            yearMonth: { $dateToString: { format: '%Y-%m', date: '$paymentDate' } },
          } },
          { $group: { _id: '$yearMonth', totalCollected: { $sum: '$amount' }, paymentCount: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ]);
      }

      case 'classMonth': {
        return this.paymentModel.aggregate([
          { $match: paymentMatch },
          { $lookup: { from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'inv' } },
          { $unwind: { path: '$inv', preserveNullAndEmptyArrays: true } },
          { $project: {
            amount: 1,
            grade: { $ifNull: ['$inv.grade', 'Unknown'] },
            yearMonth: { $dateToString: { format: '%Y-%m', date: '$paymentDate' } },
          } },
          { $group: {
            _id: { grade: '$grade', month: '$yearMonth' },
            totalCollected: { $sum: '$amount' },
            paymentCount: { $sum: 1 },
          } },
          { $sort: { '_id.grade': 1, '_id.month': 1 } },
        ]);
      }

      case 'feeCategory': {
        return this.paymentModel.aggregate([
          { $match: paymentMatch },
          { $lookup: { from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'inv' } },
          { $unwind: { path: '$inv', preserveNullAndEmptyArrays: true } },
          { $group: {
            _id: { $ifNull: ['$inv.type', 'other'] },
            totalCollected: { $sum: '$amount' },
            paymentCount: { $sum: 1 },
          } },
          { $sort: { totalCollected: -1 } },
        ]);
      }

      case 'wing': {
        return this.paymentModel.aggregate([
          { $match: paymentMatch },
          { $lookup: { from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'inv' } },
          { $unwind: { path: '$inv', preserveNullAndEmptyArrays: true } },
          { $lookup: { from: 'grades', let: { g: '$inv.grade', slug: '$schoolSlug' },
            pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$name', '$$g'] }, { $eq: ['$schoolSlug', '$$slug'] }] } } }],
            as: 'gradeDoc' } },
          { $unwind: { path: '$gradeDoc', preserveNullAndEmptyArrays: true } },
          { $group: {
            _id: { $ifNull: ['$gradeDoc.wing', 'Unassigned'] },
            totalCollected: { $sum: '$amount' },
            paymentCount: { $sum: 1 },
          } },
          { $sort: { _id: 1 } },
        ]);
      }

      case 'family': {
        return this.paymentModel.aggregate([
          { $match: paymentMatch },
          { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
          { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
          { $project: {
            amount: 1, studentName: 1,
            familyKey: { $ifNull: [{ $arrayElemAt: ['$student.guardians.phone', 0] }, 'Unknown Family'] },
          } },
          { $group: {
            _id: '$familyKey',
            totalCollected: { $sum: '$amount' },
            paymentCount: { $sum: 1 },
            students: { $addToSet: '$studentName' },
          } },
          { $sort: { totalCollected: -1 } },
        ]);
      }

      case 'exemptions': {
        return this.invoiceModel.find({ ...invoiceMatch, status: 'waived' })
          .select('invoiceNumber studentName grade totalAmount totalDiscount month')
          .lean();
      }

      case 'summary':
      default: {
        const [totals, byStatus] = await Promise.all([
          this.paymentModel.aggregate([
            { $match: paymentMatch },
            { $group: { _id: null, totalCollected: { $sum: '$amount' }, paymentCount: { $sum: 1 } } },
          ]),
          this.invoiceModel.aggregate([
            { $match: invoiceMatch },
            { $group: { _id: '$status', count: { $sum: 1 }, total: { $sum: '$totalAmount' } } },
          ]),
        ]);
        return { totals: totals[0] || { totalCollected: 0, paymentCount: 0 }, byStatus };
      }
    }
  }

  async getOutstandingReport(schoolSlug: string, params: {
    groupBy: string; grade?: string; academicYear?: string;
  }) {
    const { groupBy, grade, academicYear } = params;
    // rolledForwardInto excluded - already counted via the later invoice
    // that carried this balance forward as an "Arrears" line (see
    // generateInvoices) - same double-counting fix as getDashboard/
    // getAgingReport/ReceivableTab.
    const match: any = {
      schoolSlug, isDeleted: { $ne: true },
      status: { $in: ['sent', 'partial', 'overdue'] },
      balanceDue: { $gt: 0 }, rolledForwardInto: null,
    };
    if (grade) match.grade = grade;
    if (academicYear) match.academicYear = academicYear;

    switch (groupBy) {
      case 'class': {
        return this.invoiceModel.aggregate([
          { $match: match },
          { $group: { _id: '$grade', totalOutstanding: { $sum: '$balanceDue' }, invoiceCount: { $sum: 1 } } },
          { $sort: { totalOutstanding: -1 } },
        ]);
      }

      case 'wing': {
        return this.invoiceModel.aggregate([
          { $match: match },
          { $lookup: { from: 'grades', let: { g: '$grade', slug: '$schoolSlug' },
            pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$name', '$$g'] }, { $eq: ['$schoolSlug', '$$slug'] }] } } }],
            as: 'gradeDoc' } },
          { $unwind: { path: '$gradeDoc', preserveNullAndEmptyArrays: true } },
          { $group: {
            _id: { $ifNull: ['$gradeDoc.wing', 'Unassigned'] },
            totalOutstanding: { $sum: '$balanceDue' },
            invoiceCount: { $sum: 1 },
          } },
          { $sort: { _id: 1 } },
        ]);
      }

      case 'family':
      case 'familyHead': {
        return this.invoiceModel.aggregate([
          { $match: match },
          { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
          { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
          { $project: {
            balanceDue: 1, studentName: 1,
            familyKey: { $ifNull: [{ $arrayElemAt: ['$student.guardians.phone', 0] }, 'Unknown Family'] },
            guardianName: { $ifNull: [{ $arrayElemAt: ['$student.guardians.name', 0] }, 'Unknown'] },
          } },
          { $group: {
            _id: '$familyKey',
            guardianName: { $first: '$guardianName' },
            totalOutstanding: { $sum: '$balanceDue' },
            invoiceCount: { $sum: 1 },
            students: { $addToSet: '$studentName' },
          } },
          { $sort: { totalOutstanding: -1 } },
        ]);
      }

      case 'hold': {
        return this.invoiceModel.find({ schoolSlug, status: 'hold', isDeleted: { $ne: true } })
          .select('invoiceNumber studentName grade totalAmount balanceDue month')
          .lean();
      }

      case 'deleted': {
        return this.invoiceModel.find({ schoolSlug, isDeleted: true })
          .select('invoiceNumber studentName grade totalAmount deletedAt deletedBy deleteReason')
          .lean();
      }

      case 'summary':
      default: {
        const [total, byStatus] = await Promise.all([
          this.invoiceModel.aggregate([
            { $match: match },
            { $group: { _id: null, totalOutstanding: { $sum: '$balanceDue' }, invoiceCount: { $sum: 1 } } },
          ]),
          this.invoiceModel.aggregate([
            { $match: { schoolSlug, isDeleted: { $ne: true }, balanceDue: { $gt: 0 }, rolledForwardInto: null } },
            { $group: { _id: '$status', count: { $sum: 1 }, total: { $sum: '$balanceDue' } } },
          ]),
        ]);
        return { total: total[0] || { totalOutstanding: 0, invoiceCount: 0 }, byStatus };
      }
    }
  }

  /** Deletes a single invoice/challan - the individual-record counterpart
   * to bulkDeleteInvoices' "Undo Challans" flow (which already carries its
   * own confirmation and is unaffected here). This is the fix for the
   * accounting-integrity gap reported by the admin: deleting a fee record
   * used to succeed silently with no restriction at all, even when a
   * receipt had already been collected against it and its invoice/payment
   * postings were already sitting in the ledger.
   *
   * Two guards now apply, mirroring updateInvoice's existing
   * "cannot mutate a fully paid invoice" rule:
   *   1. A fully `paid` invoice is financial history and can never be
   *      deleted outright - the admin must first reverse every payment
   *      collected against it (see reversePayment) so nothing paid is
   *      ever silently erased.
   *   2. A partially-paid invoice (`status === 'partial'`) still has an
   *      active receipt sitting against it, so it's blocked the same way
   *      unless force-deleted with every payment reversed first.
   *
   * Once deletion is actually allowed, any GL postings this invoice made
   * (postFeeInvoiceJournal's `fee_invoice` entry) are reversed via the
   * same mirror-image convention as cancelVoucher/reversePayslipLedgerEntry
   * - never just left dangling in Trial Balance/Chart of Accounts. */
  async softDeleteInvoice(id: string, schoolSlug: string, deletedBy: string, reason?: string) {
    const invoice = await this.invoiceModel.findOne({ _id: id, schoolSlug, isDeleted: { $ne: true } });
    if (!invoice) throw new NotFoundException('Invoice not found');

    if (invoice.status === 'paid' || invoice.status === 'partial' || (invoice.paidAmount || 0) > 0) {
      const activePayments = await this.paymentModel.countDocuments({
        invoiceId: invoice._id, schoolSlug, isRefunded: { $ne: true },
      });
      if (activePayments > 0) {
        throw new BadRequestException(
          `Cannot delete invoice ${invoice.invoiceNumber} - ${activePayments} receipt(s) have already been collected ` +
          `against it. Revert/reverse the payment(s) first (see Payments > Revert Receipt), then delete.`,
        );
      }
    }

    await this.reverseLedgerForSource(
      schoolSlug, 'fee_invoice', String(invoice._id),
      `Invoice ${invoice.invoiceNumber} deleted — ${reason || 'no reason given'}`,
      deletedBy,
    );

    // An earlier invoice may have rolled its unpaid balance forward into
    // THIS one (rolledForwardInto points here — see generateInvoices). That
    // earlier invoice is excluded from Receivables/Defaulters on the
    // assumption its balance now lives on this invoice's arrears line. If
    // this invoice is deleted without undoing that, the earlier invoice is
    // orphaned — permanently invisible to every admin report — while the
    // Parent Portal (which doesn't filter on rolledForwardInto) still shows
    // it as payable. Un-roll it back onto its own books so it reappears.
    await this.invoiceModel.updateMany(
      { schoolSlug, rolledForwardInto: invoice._id },
      { $set: { rolledForwardInto: null } },
    );

    invoice.isDeleted = true;
    invoice.deletedAt = new Date();
    invoice.deletedBy = deletedBy;
    if (reason) invoice.deleteReason = reason;
    await invoice.save();
    return invoice;
  }

  /** Reverses ('reverts') an already-collected receipt instead of ever
   * deleting it - the explicit, auditable alternative the admin asked for
   * ("should ask to revert receive fee"). Un-applies the payment from its
   * invoice's paid/balance totals, reverses the payment's own `fee_payment`
   * ledger posting (mirror-image entry, same convention as every other
   * reversal in this file), and flags the payment itself via the existing
   * (previously unused) isRefunded/refundDate/refundReason fields rather
   * than inventing a parallel concept. The reversed payment record is kept
   * for audit, never deleted. */
  async reversePayment(id: string, schoolSlug: string, reversedBy: string, reason?: string) {
    const payment = await this.paymentModel.findOne({ _id: id, schoolSlug });
    if (!payment) throw new NotFoundException('Payment not found');
    if (payment.isRefunded) throw new BadRequestException('This payment has already been reverted');

    const invoice = await this.invoiceModel.findOne({ _id: payment.invoiceId, schoolSlug });
    if (invoice) {
      const newPaid = Math.max(0, (invoice.paidAmount || 0) - payment.amount);
      const newBalance = Math.max(0, invoice.totalAmount - newPaid);
      const newStatus = newBalance <= 0 && invoice.totalAmount > 0
        ? 'paid'
        : newPaid > 0 ? 'partial' : 'sent';
      await this.invoiceModel.updateOne(
        { _id: invoice._id },
        { $set: { paidAmount: newPaid, balanceDue: newBalance, status: newStatus } },
      );
    }

    await this.reverseLedgerForSource(
      schoolSlug, 'fee_payment', String(payment._id),
      `Receipt ${payment.receiptNumber} reverted — ${reason || 'no reason given'}`,
      reversedBy,
    );

    payment.isRefunded = true;
    payment.refundDate = new Date();
    payment.refundReason = reason || `Reverted by ${reversedBy}`;
    await payment.save();
    return payment;
  }

  /** Reverses every still-active JournalEntry posted for one source record
   * (sourceType+sourceId): posts the mirror-image entry (debit/credit
   * swapped, everything else unchanged - see ledger-reversal.util) and
   * marks the original 'reversed'. Never deletes a posting, only reverses
   * it, matching cancelVoucher/reversePayslipLedgerEntry's convention. A
   * record that was never actually posted to the ledger (e.g. a draft fee
   * structure/invoice with no GL entry yet) simply has nothing to reverse -
   * this is a safe no-op in that case, exactly as the task calls for. */
  private async reverseLedgerForSource(
    schoolSlug: string, sourceType: string, sourceId: string, narration: string, postedBy?: string,
  ): Promise<number> {
    const originals = await this.journalModel.find({ schoolSlug, sourceType, sourceId }).lean();
    const toReverse = originals.filter(isReversible);
    for (const original of toReverse) {
      await this.postJournalEntry(schoolSlug, {
        date: new Date(),
        reference: original.reference,
        narration,
        // Reuse the original's own sourceType (never a templated
        // `${sourceType}_reversal` string) - JournalEntry.sourceType is a
        // strict Mongoose enum with no "_reversal" variants, so that
        // previously threw an uncaught ValidationError here on every
        // delete/revert that had a real posting to reverse (surfaced to the
        // user as a generic "Internal server error"). Matches cancelVoucher's
        // existing convention: the reversal is distinguished by its own
        // `status: 'posted'` next to the original's `status: 'reversed'`,
        // not by a different sourceType.
        sourceType,
        sourceId,
        postedBy,
        lines: reverseJournalLines((original.lines || []) as any) as any,
      });
      await this.journalModel.updateOne({ _id: original._id }, { $set: { status: 'reversed' } });
    }
    return toReverse.length;
  }

  /**
   * Bulk "undo generate" - soft-deletes every invoice matching the same
   * month/scope used to generate them, so a mistaken or stale batch (e.g.
   * generated under the wrong academic year before that bug was fixed)
   * can be cleanly reverted instead of deleted one at a time. Soft delete
   * (not a hard delete) - matches the existing single-invoice convention,
   * keeps an audit trail, and every other read already filters out
   * isDeleted invoices, so these disappear from Receivables/Print/Reports
   * immediately.
   */
  async bulkDeleteInvoices(
    schoolSlug: string,
    params: {
      month: string;
      academicYear: string;
      scopeType?: 'all' | 'class' | 'section' | 'campus' | 'student';
      scopeValue?: string;
    },
    deletedBy: string,
    reason?: string,
  ) {
    if (!params.month) throw new BadRequestException('month is required');
    if (!params.academicYear) throw new BadRequestException('academicYear is required');

    const match: any = {
      schoolSlug, month: params.month, academicYear: params.academicYear, isDeleted: { $ne: true },
    };
    if (params.scopeType === 'class' && params.scopeValue) {
      match.grade = params.scopeValue;
    } else if (params.scopeType === 'section' && params.scopeValue) {
      const [g, s] = params.scopeValue.split('::');
      match.grade = g;
      if (s) match.section = s;
    } else if (params.scopeType === 'student' && params.scopeValue) {
      match.studentId = new Types.ObjectId(params.scopeValue);
    } else if (params.scopeType === 'campus' && params.scopeValue) {
      match.campus = params.scopeValue;
    }

    const toDeleteIds = (await this.invoiceModel.find(match).select('_id').lean()).map((d: any) => d._id);

    const result = await this.invoiceModel.updateMany(match, {
      $set: { isDeleted: true, deletedAt: new Date(), deletedBy, deleteReason: reason || 'Bulk reverted from Fee Assignment' },
    });

    // Same un-roll as softDeleteInvoice: an earlier invoice may have rolled
    // its balance forward into one of the invoices this bulk-deletes. Left
    // alone, that earlier invoice would be permanently orphaned - invisible
    // to Receivables/Defaulters, but still shown payable in Parent Portal.
    if (toDeleteIds.length) {
      await this.invoiceModel.updateMany(
        { schoolSlug, rolledForwardInto: { $in: toDeleteIds } },
        { $set: { rolledForwardInto: null } },
      );
    }

    if (result.matchedCount === 0) {
      const { academicYear, ...matchWithoutYear } = match;
      const anyYearMatch = await this.invoiceModel.find(matchWithoutYear).lean();
      if (anyYearMatch.length > 0) {
        const years = Array.from(new Set(anyYearMatch.map((inv: any) => inv.academicYear))).join(', ');
        throw new BadRequestException(
          `Found ${anyYearMatch.length} challan(s) for this month/scope, but under academic year(s) "${years}" - ` +
          `you're currently viewing "${params.academicYear}". Switch the Academic Year selector and try again.`,
        );
      }
    }

    return { deleted: result.modifiedCount, matched: result.matchedCount };
  }

  /**
   * Direct, one-click fix for the exact situation this whole academic-year
   * saga produces: challans that exist and are fine, just tagged under a
   * stale year because they were generated before the header-injection
   * bug was fixed. Rather than requiring the person to toggle the Academic
   * Year switcher back to the old year, delete, switch back, and
   * regenerate - this just retags the existing records in place to the
   * year they're actually being asked about. No data is deleted or
   * recreated; only the academicYear field changes.
   */
  async retagInvoiceYear(
    schoolSlug: string,
    params: {
      month: string;
      toAcademicYear: string;
      scopeType?: 'all' | 'class' | 'section' | 'campus' | 'student';
      scopeValue?: string;
    },
  ) {
    if (!params.month) throw new BadRequestException('month is required');
    if (!params.toAcademicYear) throw new BadRequestException('toAcademicYear is required');

    const match: any = {
      schoolSlug, month: params.month, academicYear: { $ne: params.toAcademicYear }, isDeleted: { $ne: true },
    };
    if (params.scopeType === 'class' && params.scopeValue) {
      match.grade = params.scopeValue;
    } else if (params.scopeType === 'section' && params.scopeValue) {
      const [g, s] = params.scopeValue.split('::');
      match.grade = g;
      if (s) match.section = s;
    } else if (params.scopeType === 'student' && params.scopeValue) {
      match.studentId = new Types.ObjectId(params.scopeValue);
    } else if (params.scopeType === 'campus' && params.scopeValue) {
      match.campus = params.scopeValue;
    }

    const before = await this.invoiceModel.find(match, { academicYear: 1 }).lean();
    const fromYears = Array.from(new Set(before.map((inv: any) => inv.academicYear)));

    const result = await this.invoiceModel.updateMany(match, { $set: { academicYear: params.toAcademicYear } });

    return {
      retagged: result.modifiedCount,
      fromYears,
      toAcademicYear: params.toAcademicYear,
    };
  }

  private formatInvoiceMonth(month: string): string {
    if (!month) return '';
    const [y, m] = month.split('-');
    const names = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const idx = parseInt(m, 10) - 1;
    return (names[idx] || m) + ' ' + y;
  }

  async getOutstandingDetailReport(schoolSlug: string, params: { grade?: string; academicYear?: string }) {
    const { grade, academicYear } = params;
    // rolledForwardInto excluded - same double-counting fix as
    // getOutstandingReport/getDashboard/getAgingReport above.
    const match: any = {
      schoolSlug, isDeleted: { $ne: true },
      status: { $in: ['sent', 'partial', 'overdue'] },
      balanceDue: { $gt: 0 }, rolledForwardInto: null,
    };
    if (grade) match.grade = grade;
    if (academicYear) match.academicYear = academicYear;

    const invoices = await this.invoiceModel.aggregate([
      { $match: match },
      { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
      { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
      { $project: {
        studentId: 1, studentName: 1, balanceDue: 1, month: 1, items: 1,
        admissionNumber: '$student.admissionNumber',
        gender: '$student.gender',
        currentGrade: { $ifNull: ['$student.currentGrade', '$grade'] },
        currentSection: '$student.currentSection',
        contact: { $ifNull: [{ $arrayElemAt: ['$student.guardians.phone', 0] }, '$student.personalPhone'] },
      } },
    ]);

    // Build per-student rows
    const studentMap = new Map<string, any>();
    for (const inv of invoices) {
      const sid = String(inv.studentId || inv.studentName);
      if (!studentMap.has(sid)) {
        studentMap.set(sid, {
          studentId: sid,
          studentName: inv.studentName,
          admissionNumber: inv.admissionNumber || '',
          gender: inv.gender || '',
          grade: inv.currentGrade || 'Unassigned',
          section: inv.currentSection || '',
          contact: inv.contact || '',
          items: [],
          subtotal: 0,
        });
      }
      const entry = studentMap.get(sid);
      const descriptions = (inv.items || []).map((i: any) => i.description).filter(Boolean).join(', ') || 'Fee';
      const particular = descriptions + ' - ' + this.formatInvoiceMonth(inv.month);
      entry.items.push({ particular, balance: inv.balanceDue });
      entry.subtotal += inv.balanceDue;
    }

    // Group students by grade + section
    const groupMap = new Map<string, any>();
    for (const student of studentMap.values()) {
      const groupKey = student.grade + '||' + student.section;
      if (!groupMap.has(groupKey)) {
        const groupLabel = student.section ? (student.grade + ' - ' + student.section) : student.grade;
        groupMap.set(groupKey, {
          grade: student.grade, section: student.section, groupLabel,
          students: [], studentCount: 0, maleCount: 0, femaleCount: 0, totalBalance: 0,
        });
      }
      const group = groupMap.get(groupKey);
      group.students.push(student);
      group.studentCount += 1;
      if (student.gender === 'male') group.maleCount += 1;
      if (student.gender === 'female') group.femaleCount += 1;
      group.totalBalance += student.subtotal;
    }

    const groups = Array.from(groupMap.values()).sort((a, b) => a.groupLabel.localeCompare(b.groupLabel));
    const grandTotal = {
      studentCount: groups.reduce((a, g) => a + g.studentCount, 0),
      totalBalance: groups.reduce((a, g) => a + g.totalBalance, 0),
    };

    return { groups, grandTotal };
  }

  async getCollectionDetailReport(schoolSlug: string, params: {
    from?: string; to?: string; month?: string; grade?: string; academicYear?: string;
  }) {
    const { from, to, month, grade, academicYear } = params;

    const paymentMatch: any = { schoolSlug, isRefunded: { $ne: true } };
    if (from || to) {
      paymentMatch.paymentDate = {};
      if (from) paymentMatch.paymentDate.$gte = new Date(from);
      if (to) paymentMatch.paymentDate.$lte = new Date(to);
    }

    const payments = await this.paymentModel.aggregate([
      { $match: paymentMatch },
      { $lookup: { from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'inv' } },
      { $unwind: { path: '$inv', preserveNullAndEmptyArrays: true } },
      ...(month ? [{ $match: { 'inv.month': month } }] : []),
      ...(grade ? [{ $match: { 'inv.grade': grade } }] : []),
      ...(academicYear ? [{ $match: { 'inv.academicYear': academicYear } }] : []),
      { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
      { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
      { $project: {
        studentId: 1, studentName: 1, amount: 1, paymentDate: 1,
        month: '$inv.month', items: '$inv.items',
        admissionNumber: '$student.admissionNumber',
        gender: '$student.gender',
        currentGrade: { $ifNull: ['$student.currentGrade', '$inv.grade'] },
        currentSection: '$student.currentSection',
        contact: { $ifNull: [{ $arrayElemAt: ['$student.guardians.phone', 0] }, '$student.personalPhone'] },
      } },
    ]);

    const studentMap = new Map<string, any>();
    for (const p of payments) {
      const sid = String(p.studentId || p.studentName);
      if (!studentMap.has(sid)) {
        studentMap.set(sid, {
          studentId: sid,
          studentName: p.studentName,
          admissionNumber: p.admissionNumber || '',
          gender: p.gender || '',
          grade: p.currentGrade || 'Unassigned',
          section: p.currentSection || '',
          contact: p.contact || '',
          items: [],
          subtotal: 0,
        });
      }
      const entry = studentMap.get(sid);
      const descriptions = (p.items || []).map((i: any) => i.description).filter(Boolean).join(', ') || 'Fee';
      const particular = descriptions + ' - ' + this.formatInvoiceMonth(p.month);
      entry.items.push({ particular, balance: p.amount });
      entry.subtotal += p.amount;
    }

    const groupMap = new Map<string, any>();
    for (const student of studentMap.values()) {
      const groupKey = student.grade + '||' + student.section;
      if (!groupMap.has(groupKey)) {
        const groupLabel = student.section ? (student.grade + ' - ' + student.section) : student.grade;
        groupMap.set(groupKey, {
          grade: student.grade, section: student.section, groupLabel,
          students: [], studentCount: 0, maleCount: 0, femaleCount: 0, totalBalance: 0,
        });
      }
      const group = groupMap.get(groupKey);
      group.students.push(student);
      group.studentCount += 1;
      if (student.gender === 'male') group.maleCount += 1;
      if (student.gender === 'female') group.femaleCount += 1;
      group.totalBalance += student.subtotal;
    }

    const groups = Array.from(groupMap.values()).sort((a, b) => a.groupLabel.localeCompare(b.groupLabel));
    const grandTotal = {
      studentCount: groups.reduce((a, g) => a + g.studentCount, 0),
      totalBalance: groups.reduce((a, g) => a + g.totalBalance, 0),
    };

    return { groups, grandTotal };
  }

  // ============================================================
  // DISCOUNT SUMMARY REPORT
  // Every discount/scholarship actually billed - not the assignment
  // config (see getDiscountPrograms/FeeAssignment CRUD below), but what
  // those assignments produced on real invoices: who got how much, from
  // which program, on which fee head, and the resulting concentration by
  // class/campus/program plus a month-over-month trend - with
  // auto-generated insight sentences a finance admin can read without
  // doing their own analysis first.
  // ============================================================
  async getDiscountSummaryReport(schoolSlug: string, params: {
    academicYear?: string; grade?: string; campusId?: string; programId?: string; from?: string; to?: string;
  }) {
    const { academicYear, grade, campusId, programId, from, to } = params;

    const baseMatch: any = { schoolSlug, isDeleted: { $ne: true } };
    if (academicYear) baseMatch.academicYear = academicYear;
    if (grade) baseMatch.grade = grade;
    if (campusId) baseMatch.campusId = new Types.ObjectId(campusId);
    if (from || to) {
      baseMatch.createdAt = {};
      if (from) baseMatch.createdAt.$gte = new Date(from);
      if (to) baseMatch.createdAt.$lte = new Date(to);
    }

    // Total billed revenue for the same scope (discounted or not) - the
    // denominator for "what % of revenue was given away" below. Computed
    // from the same match minus the discount filter, so a grade/campus/
    // date-range filter narrows both sides consistently.
    const [{ totalBilled = 0 } = {}] = await this.invoiceModel.aggregate([
      { $match: baseMatch },
      { $group: { _id: null, totalBilled: { $sum: '$totalAmount' } } },
    ]);

    const invoices = await this.invoiceModel.aggregate([
      { $match: { ...baseMatch, totalDiscount: { $gt: 0 } } },
      { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
      { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
      { $project: {
        invoiceNumber: 1, studentId: 1, studentName: 1, grade: 1, section: 1, campus: 1,
        month: 1, academicYear: 1, totalAmount: 1, totalDiscount: 1, paidAmount: 1, balanceDue: 1, status: 1, items: 1,
        grNo: '$student.grNo',
        guardianName: { $arrayElemAt: ['$student.guardians.name', 0] },
        guardianPhone: { $arrayElemAt: ['$student.guardians.phone', 0] },
      } },
    ]);

    const programs = await this.discountProgramModel.find({ schoolSlug }).lean();
    const programByName = new Map(programs.map((p: any) => [p.name, p]));
    const wantProgram = programId ? programs.find((p: any) => String(p._id) === programId) : null;

    // Explode every invoice -> every discounted line -> every contributing
    // breakdown entry (one program can share a line with e.g. a structure-
    // wide default discount) into one flat detail row. A pre-breakdown
    // invoice (discount>0 but no discountBreakdown entries, from before
    // that field existed) still gets a single generic row rather than
    // silently vanishing from the report.
    const detail: any[] = [];
    for (const inv of invoices) {
      for (const item of (inv.items || [])) {
        if (!item.discount) continue;
        const entries = (item.discountBreakdown && item.discountBreakdown.length > 0)
          ? item.discountBreakdown
          : [{ label: 'Discount', amount: item.discount }];
        for (const entry of entries) {
          const program = programByName.get(entry.label);
          if (wantProgram && program?._id?.toString() !== programId) continue;
          if (wantProgram && !program) continue;
          detail.push({
            invoiceId: String(inv._id), invoiceNumber: inv.invoiceNumber,
            studentId: String(inv.studentId || ''), studentName: inv.studentName,
            grNo: inv.grNo || '', grade: inv.grade || 'Unassigned', section: inv.section || '', campus: inv.campus || '',
            guardianName: inv.guardianName || '', guardianPhone: inv.guardianPhone || '',
            month: inv.month, academicYear: inv.academicYear,
            feeHead: item.feeHead || item.description || 'Fee',
            baseAmount: item.amount, discountAmount: entry.amount,
            programLabel: entry.label, programType: program?.type || 'other',
            invoiceTotal: inv.totalAmount, invoiceStatus: inv.status, paidAmount: inv.paidAmount, balanceDue: inv.balanceDue,
          });
        }
      }
    }

    const totalDiscountAmount = detail.reduce((a, d) => a + d.discountAmount, 0);
    const uniqueStudentIds = new Set(detail.map(d => d.studentId).filter(Boolean));
    const uniqueInvoiceIds = new Set(detail.map(d => d.invoiceId));

    // By program (and the "Structure Discount"/pre-breakdown rows, which
    // group under their own label with type 'other' rather than being
    // forced into a program they don't belong to).
    const programGroupMap = new Map<string, any>();
    for (const d of detail) {
      const key = d.programLabel;
      if (!programGroupMap.has(key)) {
        programGroupMap.set(key, { label: d.programLabel, type: d.programType, studentIds: new Set<string>(), invoiceIds: new Set<string>(), totalAmount: 0 });
      }
      const g = programGroupMap.get(key);
      g.studentIds.add(d.studentId); g.invoiceIds.add(d.invoiceId); g.totalAmount += d.discountAmount;
    }
    const byProgram = Array.from(programGroupMap.values())
      .map(g => ({ label: g.label, type: g.type, studentsCount: g.studentIds.size, invoicesCount: g.invoiceIds.size, totalAmount: g.totalAmount, avgAmount: g.totalAmount / g.studentIds.size }))
      .sort((a, b) => b.totalAmount - a.totalAmount);

    // By class & section, with "% of that class actually discounted"
    // against the school's real current enrollment for the same scope.
    const classGroupMap = new Map<string, any>();
    for (const d of detail) {
      const key = d.grade + '||' + d.section;
      if (!classGroupMap.has(key)) {
        classGroupMap.set(key, { grade: d.grade, section: d.section, studentIds: new Set<string>(), totalAmount: 0 });
      }
      const g = classGroupMap.get(key);
      g.studentIds.add(d.studentId); g.totalAmount += d.discountAmount;
    }
    const classEnrollmentMatch: any = { schoolSlug, status: 'active' };
    if (academicYear) classEnrollmentMatch.currentAcademicYear = academicYear;
    if (grade) classEnrollmentMatch.currentGrade = grade;
    const classEnrollment = await this.studentModel.aggregate([
      { $match: classEnrollmentMatch },
      { $group: { _id: { grade: '$currentGrade', section: '$currentSection' }, count: { $sum: 1 } } },
    ]);
    const enrollmentByClass = new Map(classEnrollment.map((c: any) => [`${c._id.grade}||${c._id.section || ''}`, c.count]));
    const byClass = Array.from(classGroupMap.values())
      .map(g => {
        const label = g.section ? `${g.grade} - ${g.section}` : g.grade;
        const classTotalStudents = enrollmentByClass.get(`${g.grade}||${g.section || ''}`) || g.studentIds.size;
        return {
          grade: g.grade, section: g.section, label,
          studentsCount: g.studentIds.size, classTotalStudents,
          pctOfClass: classTotalStudents > 0 ? (g.studentIds.size / classTotalStudents) * 100 : 0,
          totalAmount: g.totalAmount,
        };
      })
      .sort((a, b) => b.totalAmount - a.totalAmount);

    // By campus.
    const campusGroupMap = new Map<string, any>();
    for (const d of detail) {
      const key = d.campus || 'Unassigned';
      if (!campusGroupMap.has(key)) campusGroupMap.set(key, { campus: key, studentIds: new Set<string>(), totalAmount: 0 });
      const g = campusGroupMap.get(key);
      g.studentIds.add(d.studentId); g.totalAmount += d.discountAmount;
    }
    const byCampus = Array.from(campusGroupMap.values())
      .map(g => ({ campus: g.campus, studentsCount: g.studentIds.size, totalAmount: g.totalAmount }))
      .sort((a, b) => b.totalAmount - a.totalAmount);

    // Month-over-month trend.
    const monthGroupMap = new Map<string, any>();
    for (const d of detail) {
      if (!monthGroupMap.has(d.month)) monthGroupMap.set(d.month, { month: d.month, studentIds: new Set<string>(), totalAmount: 0 });
      const g = monthGroupMap.get(d.month);
      g.studentIds.add(d.studentId); g.totalAmount += d.discountAmount;
    }
    const trend = Array.from(monthGroupMap.values())
      .map(g => ({ month: g.month, studentsCount: g.studentIds.size, totalAmount: g.totalAmount }))
      .sort((a, b) => a.month.localeCompare(b.month));

    // Top discounted students, each with every program they draw from.
    const studentGroupMap = new Map<string, any>();
    for (const d of detail) {
      if (!d.studentId) continue;
      if (!studentGroupMap.has(d.studentId)) {
        studentGroupMap.set(d.studentId, {
          studentId: d.studentId, studentName: d.studentName, grNo: d.grNo,
          grade: d.grade, section: d.section, guardianName: d.guardianName, guardianPhone: d.guardianPhone,
          programs: new Set<string>(), totalAmount: 0,
        });
      }
      const g = studentGroupMap.get(d.studentId);
      g.programs.add(d.programLabel); g.totalAmount += d.discountAmount;
    }
    const topStudents = Array.from(studentGroupMap.values())
      .map(g => ({ ...g, programs: Array.from(g.programs) }))
      .sort((a, b) => b.totalAmount - a.totalAmount)
      .slice(0, 25);

    // Cap utilization — percentage-type programs with a maxAmount cap:
    // how much of that cap has each student-program pairing actually used
    // (billed so far), flagged once utilization crosses 80% so finance can
    // review before it's fully exhausted mid-year.
    const capUtilization: any[] = [];
    for (const [studentId, student] of studentGroupMap.entries()) {
      for (const programLabel of student.programs) {
        const program = programByName.get(programLabel);
        if (!program || !program.maxAmount) continue;
        const usedAmount = detail
          .filter(d => d.studentId === studentId && d.programLabel === programLabel)
          .reduce((a, d) => a + d.discountAmount, 0);
        const utilizationPct = (usedAmount / program.maxAmount) * 100;
        if (utilizationPct >= 80) {
          capUtilization.push({
            studentId, studentName: student.studentName, grNo: student.grNo,
            programLabel, usedAmount, maxAmount: program.maxAmount, utilizationPct,
          });
        }
      }
    }
    capUtilization.sort((a, b) => b.utilizationPct - a.utilizationPct);

    // By type (scholarship / discount / grant / incentive / other).
    const typeGroupMap = new Map<string, number>();
    for (const d of detail) typeGroupMap.set(d.programType, (typeGroupMap.get(d.programType) || 0) + d.discountAmount);
    const byType = Array.from(typeGroupMap.entries()).map(([type, totalAmount]) => ({ type, totalAmount })).sort((a, b) => b.totalAmount - a.totalAmount);

    // Auto-generated, plain-English insights.
    const insights: string[] = [];
    const pctOfRevenue = totalBilled > 0 ? (totalDiscountAmount / totalBilled) * 100 : 0;
    insights.push(`Rs ${Math.round(totalDiscountAmount).toLocaleString()} in total discounts/scholarships was extended across ${uniqueStudentIds.size} student(s) and ${uniqueInvoiceIds.size} invoice(s)${totalBilled > 0 ? ` - ${pctOfRevenue.toFixed(1)}% of total billed revenue in this scope` : ''}.`);
    if (byProgram.length > 0) {
      const top = byProgram[0];
      const topPct = totalDiscountAmount > 0 ? (top.totalAmount / totalDiscountAmount) * 100 : 0;
      insights.push(`"${top.label}" is the single largest source of discounts: Rs ${Math.round(top.totalAmount).toLocaleString()} (${topPct.toFixed(1)}% of all discounts) across ${top.studentsCount} student(s).`);
    }
    if (byClass.length > 0) {
      const topClass = [...byClass].sort((a, b) => b.pctOfClass - a.pctOfClass)[0];
      if (topClass && topClass.classTotalStudents > 0) {
        insights.push(`${topClass.label} has the highest concentration of discounted students: ${topClass.studentsCount} of ${topClass.classTotalStudents} (${topClass.pctOfClass.toFixed(1)}%).`);
      }
    }
    if (capUtilization.length > 0) {
      insights.push(`${capUtilization.length} student-program assignment(s) have used 80% or more of their discount program's maximum cap and may need review before the cap is fully exhausted.`);
    }
    if (trend.length >= 2) {
      const last = trend[trend.length - 1], prev = trend[trend.length - 2];
      if (prev.totalAmount > 0) {
        const change = ((last.totalAmount - prev.totalAmount) / prev.totalAmount) * 100;
        insights.push(`Discounts ${change >= 0 ? 'rose' : 'fell'} ${Math.abs(change).toFixed(1)}% from ${this.formatInvoiceMonth(prev.month)} to ${this.formatInvoiceMonth(last.month)}.`);
      }
    }
    if (byType.length > 1) {
      const scholarshipAmount = typeGroupMap.get('scholarship') || 0;
      if (scholarshipAmount > 0 && totalDiscountAmount > 0) {
        insights.push(`Scholarships make up ${((scholarshipAmount / totalDiscountAmount) * 100).toFixed(1)}% of total discount value; the remainder is general discounts, grants and incentives.`);
      }
    }

    return {
      summary: {
        totalDiscountAmount, totalBilled, pctOfRevenue,
        uniqueStudentsCount: uniqueStudentIds.size, invoicesCount: uniqueInvoiceIds.size,
        avgDiscountPerStudent: uniqueStudentIds.size > 0 ? totalDiscountAmount / uniqueStudentIds.size : 0,
        activeProgramsCount: programs.filter((p: any) => p.isActive).length,
      },
      insights,
      byProgram, byClass, byCampus, byType, trend, topStudents, capUtilization,
      detail,
    };
  }

  // ============================================================
  // DISCOUNT / SCHOLARSHIP PROGRAMS
  // ============================================================
  async getDiscountPrograms(schoolSlug: string) {
    return this.discountProgramModel.find({ schoolSlug }).sort({ name: 1 }).lean();
  }

  async createDiscountProgram(data: any) {
    const program = new this.discountProgramModel(data);
    return program.save();
  }

  async updateDiscountProgram(id: string, schoolSlug: string, data: any) {
    const program = await this.discountProgramModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
    if (!program) throw new NotFoundException('Discount program not found');
    return program;
  }

  async deleteDiscountProgram(id: string, schoolSlug: string) {
    const program = await this.discountProgramModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: { isActive: false } });
    if (!program) throw new NotFoundException('Discount program not found');
    return { message: 'Discount program deactivated' };
  }

  // ============================================================
  // FEE ASSIGNMENTS (assign a discount/scholarship to a student,
  // family, class, section, or campus)
  // ============================================================
  async getFeeAssignments(schoolSlug: string) {
    const assignments = await this.feeAssignmentModel.find({ schoolSlug, isActive: true }).sort({ createdAt: -1 }).lean();

    // Student-targeted assignments carry a denormalized targetLabel/targetPhoto
    // snapshot from whenever they were created - a frontend bug once saved that
    // as the literal placeholder "Student" for every one of them (see item 36
    // follow-up), and even correctly-saved ones go stale the moment a student's
    // name changes or a photo is added later. Resolving the real student live
    // here fixes every existing record retroactively, not just newly-created
    // ones, and adds their photo for the admin to visually confirm who's who.
    const studentIds = assignments.filter((a: any) => a.targetType === 'student').map((a: any) => a.targetValue);
    if (studentIds.length > 0) {
      const students = await this.studentModel
        .find({ schoolSlug, _id: { $in: studentIds } })
        .select('firstName lastName admissionNumber photo')
        .lean();
      const studentById = new Map(students.map((s: any) => [String(s._id), s]));
      for (const a of assignments as any[]) {
        if (a.targetType !== 'student') continue;
        const student = studentById.get(String(a.targetValue));
        if (!student) continue;
        a.targetLabel = `${student.firstName || ''} ${student.lastName || ''}`.trim() + (student.admissionNumber ? ` (${student.admissionNumber})` : '');
        a.targetPhoto = student.photo || null;
      }
    }

    return assignments;
  }

  async createFeeAssignment(data: any) {
    if (data.discountProgramId) {
      const program = await this.discountProgramModel.findOne({ _id: data.discountProgramId, schoolSlug: data.schoolSlug });
      if (!program) throw new BadRequestException('Discount program not found');
      data.discountProgramName = program.name;
    } else if (!data.overrideValueType || data.overrideValue == null) {
      throw new BadRequestException('Either a discount program or an override value/type is required');
    }
    // A manual (non-programme) override is validated here - see FEE-03. A
    // programme-based assignment is trusted (the programme itself was
    // already validated when created), and the per-item cap that stops a
    // discount exceeding the actual fee is enforced at invoice-generation
    // time (generateInvoices), since it depends on the real billed amount.
    if (!data.discountProgramId) {
      if (data.overrideValue < 0) throw new BadRequestException('Discount value cannot be negative');
      if (data.overrideValueType === 'percentage' && data.overrideValue > 100) {
        throw new BadRequestException('A percentage discount cannot exceed 100%');
      }
    }
    const assignment = await new this.feeAssignmentModel(data).save();

    // FEE-06 — a discount assigned AFTER a student's challan for the month
    // was already generated used to just sit there until someone happened
    // to notice and re-click "Generate Challans" (see item 36 / the resync
    // mechanism in generateInvoices above). That's exactly the "I assigned
    // the discount but the challan still doesn't show it" report - resync
    // eligible (unpaid, nothing collected) invoices immediately instead of
    // depending on the admin remembering an extra manual step. Never blocks
    // the assignment itself from saving if this best-effort pass fails.
    let resynced = 0;
    try {
      resynced = await this.resyncInvoicesForNewAssignment(data.schoolSlug, assignment);
    } catch { /* the assignment is saved either way; next manual "Generate Challans" run still picks it up */ }

    return { ...assignment.toObject(), _resynced: resynced };
  }

  /** Students currently matched by a FeeAssignment's target - same
   * student/family/class/section/campus matching rules generateInvoices
   * uses when applying assignments to a billed invoice, just resolving
   * "who" instead of "does this one student match". */
  private async getAffectedStudentIdsForAssignment(schoolSlug: string, assignment: { targetType: string; targetValue: string }): Promise<string[]> {
    if (assignment.targetType === 'student') return [assignment.targetValue];
    if (assignment.targetType === 'family') {
      const students = await this.studentModel.find({ schoolSlug, familyId: assignment.targetValue }).select('_id').lean();
      return students.map((s: any) => String(s._id));
    }
    if (assignment.targetType === 'class') {
      const students = await this.studentModel.find({ schoolSlug, currentGrade: assignment.targetValue }).select('_id').lean();
      return students.map((s: any) => String(s._id));
    }
    if (assignment.targetType === 'section') {
      const [grade, section] = String(assignment.targetValue).split('::');
      const students = await this.studentModel.find({ schoolSlug, currentGrade: grade, currentSection: section }).select('_id').lean();
      return students.map((s: any) => String(s._id));
    }
    if (assignment.targetType === 'campus') {
      const campus = await this.campusModel.findOne({ schoolSlug, name: assignment.targetValue }).lean();
      if (!campus) return [];
      const students = await this.studentModel.find({ schoolSlug, campusId: String((campus as any)._id) }).select('_id').lean();
      return students.map((s: any) => String(s._id));
    }
    return [];
  }

  /** Re-runs generateInvoices (scoped to just one student+month at a time,
   * reusing its existing, already-tested resync path - see
   * canResyncInvoiceDiscount) for every still-unpaid invoice this new
   * assignment now covers. Returns how many were actually updated. */
  private async resyncInvoicesForNewAssignment(schoolSlug: string, assignment: any): Promise<number> {
    const studentIds = await this.getAffectedStudentIdsForAssignment(schoolSlug, assignment);
    if (studentIds.length === 0) return 0;

    const candidateInvoices = await this.invoiceModel.find(
      { schoolSlug, studentId: { $in: studentIds.map((id) => new Types.ObjectId(id)) }, isDeleted: { $ne: true } },
      { studentId: 1, month: 1, academicYear: 1, paidAmount: 1, status: 1 },
    ).lean();
    const resyncable = candidateInvoices.filter((inv: any) => canResyncInvoiceDiscount(inv));

    let resynced = 0;
    for (const inv of resyncable) {
      const result = await this.generateInvoices(schoolSlug, {
        month: (inv as any).month,
        academicYear: (inv as any).academicYear,
        scopeType: 'student',
        scopeValue: String((inv as any).studentId),
      });
      resynced += result.discountsSynced || 0;
    }
    return resynced;
  }

  /** Edits an existing discount assignment's discount source (program or
   * custom override), fee-head restriction, effective dates, and notes.
   * Deliberately does NOT allow re-targeting a different student/family/
   * class/section/campus - the "Assign Discount" list had no edit action
   * at all before this (only Remove), so a school correcting a wrong
   * discount value had to delete and recreate the assignment from
   * scratch, losing its original creation date in the process. Reuses
   * the exact same validation as createFeeAssignment, and the same
   * resync-eligible-unpaid-invoices follow-up (FEE-06) so a corrected
   * discount actually reaches an already-generated-but-unpaid challan
   * without the admin needing to remember a separate "Generate Challans"
   * re-run. */
  async updateFeeAssignment(id: string, schoolSlug: string, data: any) {
    const assignment = await this.feeAssignmentModel.findOne({ _id: id, schoolSlug, isActive: true });
    if (!assignment) throw new NotFoundException('Fee assignment not found');

    if (data.discountProgramId) {
      const program = await this.discountProgramModel.findOne({ _id: data.discountProgramId, schoolSlug });
      if (!program) throw new BadRequestException('Discount program not found');
      assignment.discountProgramId = data.discountProgramId;
      assignment.discountProgramName = program.name;
      assignment.overrideValueType = undefined as any;
      assignment.overrideValue = undefined as any;
    } else {
      if (data.overrideValue == null || !data.overrideValueType) {
        throw new BadRequestException('Either a discount program or an override value/type is required');
      }
      if (data.overrideValue < 0) throw new BadRequestException('Discount value cannot be negative');
      if (data.overrideValueType === 'percentage' && data.overrideValue > 100) {
        throw new BadRequestException('A percentage discount cannot exceed 100%');
      }
      assignment.discountProgramId = null as any;
      assignment.discountProgramName = undefined as any;
      assignment.overrideValueType = data.overrideValueType;
      assignment.overrideValue = data.overrideValue;
    }
    if ('feeHeadName' in data) assignment.feeHeadName = data.feeHeadName || undefined as any;
    if ('effectiveFrom' in data) assignment.effectiveFrom = data.effectiveFrom || undefined as any;
    if ('effectiveTo' in data) assignment.effectiveTo = data.effectiveTo || undefined as any;
    if ('notes' in data) assignment.notes = data.notes || undefined as any;
    await assignment.save();

    let resynced = 0;
    try {
      resynced = await this.resyncInvoicesForNewAssignment(schoolSlug, assignment);
    } catch { /* the edit is saved either way; next manual "Generate Challans" run still picks it up */ }

    return { ...assignment.toObject(), _resynced: resynced };
  }

  async deleteFeeAssignment(id: string, schoolSlug: string) {
    const assignment = await this.feeAssignmentModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: { isActive: false } });
    if (!assignment) throw new NotFoundException('Fee assignment not found');
    return { message: 'Fee assignment removed' };
  }

  // ============================================================
  // STUDENT FEE ASSIGNMENT (the real "Assign Fee" workflow - FEE-02)
  // A student's explicit fee-structure assignment, distinct from
  // FeeAssignment above (which only ever assigns a discount). Two students
  // in the same class/section can each carry a different one of these and
  // bill correctly - see generateInvoices' preference for this over the
  // grade/section/campus auto-match.
  // ============================================================
  async getStudentFeeAssignments(schoolSlug: string, studentId?: string) {
    const filter: any = { schoolSlug };
    if (studentId) filter.studentId = studentId;
    return this.studentFeeAssignmentModel.find(filter).sort({ createdAt: -1 }).lean();
  }

  /** Assigns a fee structure to one student for a period. Many schools
   * deliberately stack several structures on one student at once (e.g. a
   * monthly tuition structure plus a separate annual-fee structure) - that's
   * legitimate as long as the structures don't bill the same fee head
   * twice, since generateInvoices already combines every concurrently-active
   * structure into one invoice. So a date-overlapping existing assignment
   * only blocks the new one when the two structures actually share a fee
   * head (or are the literal same structure) - see feeHeadsOverlap. Anything
   * else is created ADDITIVELY alongside the existing assignment(s), not as
   * a replacement. A genuine conflict returns a conflict description
   * instead - the caller (UI) shows the warning and, only if the user
   * deliberately confirms, resends with replace:true. Replacing never
   * deletes the old assignment - it's deactivated and dated, preserving
   * assignment history exactly as required. */
  async assignFeeStructure(schoolSlug: string, data: {
    studentId: string; feeStructureId: string; academicYear: string;
    effectiveFrom: string | Date; effectiveTo?: string | Date | null;
    assignedBy?: string; notes?: string; replace?: boolean;
  }) {
    const structure = await this.feeStructModel.findOne({ _id: data.feeStructureId, schoolSlug }).lean();
    if (!structure) throw new BadRequestException('Fee structure not found');
    const student = await this.studentModel.findOne({ _id: data.studentId, schoolSlug }).lean();
    if (!student) throw new BadRequestException('Student not found');

    const from = new Date(data.effectiveFrom);
    const to = data.effectiveTo ? new Date(data.effectiveTo) : null;
    const newHeads = ((structure as any).items || []).map((it: any) => it.feeHead);

    const existingActive = await this.studentFeeAssignmentModel.find({
      schoolSlug, studentId: data.studentId, isActive: true, academicYear: data.academicYear,
    }).lean();
    const dateOverlapping = findConflictingAssignments(existingActive as any[], from, to);

    const conflicting: any[] = [];
    const sharedHeadsByAssignment = new Map<string, string[]>();
    if (dateOverlapping.length > 0) {
      const otherStructureIds = [...new Set(dateOverlapping.map((a: any) => String(a.feeStructureId)))];
      const otherStructures = await this.feeStructModel.find({ _id: { $in: otherStructureIds } }).lean();
      const headsByStructureId = new Map(otherStructures.map((s: any) => [String(s._id), ((s as any).items || []).map((it: any) => it.feeHead)]));
      for (const a of dateOverlapping as any[]) {
        const otherHeads = headsByStructureId.get(String(a.feeStructureId)) || [];
        const shared = feeHeadsOverlap(newHeads, otherHeads);
        // Re-assigning the exact same structure is always a conflict, even
        // with no (or empty) items to compare heads on.
        if (shared.length > 0 || String(a.feeStructureId) === String(data.feeStructureId)) {
          conflicting.push(a);
          sharedHeadsByAssignment.set(String(a._id), shared);
        }
      }
    }

    if (conflicting.length > 0 && !data.replace) {
      const sharedHeadNames = [...new Set(conflicting.flatMap((c: any) => sharedHeadsByAssignment.get(String(c._id)) || []))];
      const headsNote = sharedHeadNames.length > 0 ? ` that shares the fee head(s): ${sharedHeadNames.join(', ')}` : '';
      return {
        conflict: true,
        message: `${(student as any).firstName || ''} ${(student as any).lastName || ''} already has an active fee assignment (${conflicting.map((c: any) => c.feeStructureName).join(', ')}) covering this period${headsNote}. Confirm to replace it.`,
        conflicting,
      };
    }

    if (conflicting.length > 0) {
      await this.studentFeeAssignmentModel.updateMany(
        { _id: { $in: conflicting.map((c: any) => c._id) } },
        { $set: { isActive: false, replacedAt: new Date(), effectiveTo: from } },
      );
    }

    const assignment = await this.studentFeeAssignmentModel.create({
      studentId: data.studentId,
      studentName: studentFullName(student as any),
      feeStructureId: data.feeStructureId,
      feeStructureName: structure.name,
      academicYear: data.academicYear,
      effectiveFrom: from, effectiveTo: to,
      assignedBy: data.assignedBy, notes: data.notes,
      schoolSlug,
    });
    return { conflict: false, assignment };
  }

  /** Bulk convenience for assigning the same structure to many students at
   * once (a whole class, a filtered selection, etc - see FEE-02). Runs each
   * student through the same single-assignment conflict logic rather than
   * a raw insertMany, so a student who already has a conflicting
   * assignment is reported, not silently overwritten or silently skipped.
   *
   * Each student is independent, so this runs them concurrently rather than
   * one at a time in a for-loop: a "Multiple Students"/"Whole Class" pick of
   * 20-30+ students run sequentially could push the request past the
   * frontend's timeout, which then reported a flat "Failed to assign fee
   * structure" to the admin even though the backend kept going and was
   * still creating assignments behind the scenes - a confusing partial
   * state. Each student's outcome is also caught individually now, so one
   * bad id (e.g. a student since transferred/deleted) no longer aborts the
   * whole batch - it's reported per-student instead, the same way
   * bulkImportFeeAssignments already reports per-row. */
  async bulkAssignFeeStructure(schoolSlug: string, data: {
    studentIds: string[]; feeStructureId: string; academicYear: string;
    effectiveFrom: string | Date; effectiveTo?: string | Date | null;
    assignedBy?: string; notes?: string; replace?: boolean;
  }) {
    const results = await Promise.all(data.studentIds.map(async (studentId) => {
      try {
        const result = await this.assignFeeStructure(schoolSlug, { ...data, studentId });
        return { studentId, conflict: !!result.conflict, error: false, message: result.conflict ? result.message : undefined };
      } catch (err: any) {
        return { studentId, conflict: false, error: true, message: err?.message || 'Failed to assign.' };
      }
    }));
    return {
      assigned: results.filter(r => !r.conflict && !r.error).length,
      conflicts: results.filter(r => r.conflict),
      errors: results.filter(r => r.error),
    };
  }

  /** CSV/spreadsheet bulk import for the common real-world case a single
   * fee structure can't cover: a class where different students have
   * genuinely different, individually-negotiated fee structures (sibling
   * discounts, special concessions, etc - see the auto-match ambiguity
   * this exact scenario triggers in generateInvoices/fee-structure-match.util.ts).
   * Assigning ~20+ students one at a time through the single-assignment
   * modal doesn't scale; this lets a school paste/upload a spreadsheet of
   * student -> fee structure pairs instead. Runs every row through the
   * same conflict-checked assignFeeStructure used everywhere else - never
   * a raw insertMany - so a row that would silently double up a student's
   * assignment is reported per-row instead, exactly like bulkImportCOA's
   * per-row created/updated/error reporting. */
  async bulkImportFeeAssignments(schoolSlug: string, rows: any[], opts: {
    academicYear: string; assignedBy?: string; replace?: boolean;
  }) {
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new BadRequestException('No rows to import.');
    }

    // admissionNumber is free text (whatever the school typed at
    // enrollment, or their own legacy scheme on import) - collapsing all
    // internal whitespace (including stray double-spaces and non-breaking
    // spaces pasted in from Excel) to a single space before comparing
    // means "GR  00122", "GR 00122" and "GR 00122" all still match,
    // without silently touching the digits themselves (no zero-padding
    // normalization - "GR 013" and "GR 0013" may genuinely be different
    // students).
    const normalizeKey = (v: string) => v.trim().toLowerCase().replace(/\s+/g, ' ');
    const students = await this.studentModel.find({ schoolSlug }).select('_id firstName lastName admissionNumber studentId').lean();
    const studentByAdmissionNumber = new Map(students.filter((s: any) => s.admissionNumber).map((s: any) => [normalizeKey(String(s.admissionNumber)), s]));
    const studentByStudentId = new Map(students.filter((s: any) => s.studentId).map((s: any) => [normalizeKey(String(s.studentId)), s]));

    const structures = await this.feeStructModel.find({ schoolSlug, isActive: true }).select('_id name').lean();
    const structuresByName = new Map<string, any[]>();
    for (const fs of structures as any[]) {
      const key = String(fs.name).trim().toLowerCase();
      (structuresByName.get(key) ?? structuresByName.set(key, []).get(key)!).push(fs);
    }

    const results: Array<{ row: number; student?: string; status: 'assigned' | 'conflict' | 'error'; message?: string }> = [];

    for (let i = 0; i < rows.length; i++) {
      const raw = rows[i] || {};
      const studentKey = normalizeKey(String(raw.admissionNumber || raw.studentId || ''));
      const structureName = String(raw.feeStructureName || '').trim();
      const effectiveFrom = String(raw.effectiveFrom || '').trim();

      try {
        if (!studentKey) throw new Error('"admissionNumber" (or "studentId") is required.');
        if (!structureName) throw new Error('"feeStructureName" is required.');
        if (!effectiveFrom) throw new Error('"effectiveFrom" is required (e.g. 2026-09-01).');

        const student = studentByAdmissionNumber.get(studentKey) || studentByStudentId.get(studentKey);
        if (!student) throw new Error(`No student found with admission number / student ID "${raw.admissionNumber || raw.studentId}".`);

        const matchingStructures = structuresByName.get(structureName.toLowerCase()) || [];
        if (matchingStructures.length === 0) throw new Error(`No active fee structure named "${structureName}" found.`);
        if (matchingStructures.length > 1) throw new Error(`${matchingStructures.length} active fee structures are named "${structureName}" - rename them to be unique before bulk-importing.`);

        const result = await this.assignFeeStructure(schoolSlug, {
          studentId: String((student as any)._id),
          feeStructureId: String(matchingStructures[0]._id),
          academicYear: opts.academicYear,
          effectiveFrom,
          effectiveTo: raw.effectiveTo || null,
          assignedBy: opts.assignedBy,
          notes: raw.notes || undefined,
          replace: opts.replace,
        });

        if (result.conflict) {
          results.push({ row: i + 1, student: `${(student as any).firstName || ''} ${(student as any).lastName || ''}`.trim(), status: 'conflict', message: result.message });
        } else {
          results.push({ row: i + 1, student: `${(student as any).firstName || ''} ${(student as any).lastName || ''}`.trim(), status: 'assigned' });
        }
      } catch (err: any) {
        results.push({ row: i + 1, status: 'error', message: err?.message || 'Import failed.' });
      }
    }

    const errors = results.filter(r => r.status === 'error');
    const notFoundCount = errors.filter(r => r.message?.startsWith('No student found')).length;
    // If every (or nearly every) row failed on student lookup, the file's
    // admission numbers almost certainly don't match this school's actual
    // format (a different scheme, a stale export, etc.) rather than 179
    // individual typos - show a handful of real admission numbers from
    // this school right in the result so the mismatch is obvious without
    // needing to cross-check the Student Directory separately.
    let hint: string | undefined;
    if (rows.length >= 5 && notFoundCount >= rows.length * 0.8) {
      const samples = [...studentByAdmissionNumber.values()].slice(0, 5).map((s: any) => s.admissionNumber);
      hint = samples.length > 0
        ? `Almost every row failed to match a student. This school's actual admission numbers look like: ${samples.join(', ')} - check that your file's admissionNumber column uses the exact same format.`
        : `Almost every row failed to match a student, and this school has no students with an admissionNumber on file at all - use the studentId column instead, or set admission numbers on the student records first.`;
    }

    return {
      assigned: results.filter(r => r.status === 'assigned').length,
      conflicts: results.filter(r => r.status === 'conflict'),
      errors,
      hint,
    };
  }

  /** A direct, in-place correction of an existing assignment's dates/notes
   * (and, optionally, which fee structure it points to) - the same
   * "didn't exist before" gap as the sibling discount assignment's
   * updateFeeAssignment, fixed the same way: edit the record itself
   * instead of deleting and recreating it (which would lose its original
   * creation date). Deliberately does NOT re-run assignFeeStructure's
   * conflict-detection - that logic exists to stop a NEW assignment from
   * silently double-booking a fee head; correcting an assignment that
   * already exists (a typo'd date, a wrong structure picked) is an
   * admin-initiated fix, not a new booking, so it's trusted the same way
   * updateFeeAssignment trusts a discount edit. */
  async updateStudentFeeAssignment(id: string, schoolSlug: string, data: {
    feeStructureId?: string; academicYear?: string;
    effectiveFrom?: string | Date; effectiveTo?: string | Date | null; notes?: string;
  }) {
    const assignment = await this.studentFeeAssignmentModel.findOne({ _id: id, schoolSlug, isActive: true });
    if (!assignment) throw new NotFoundException('Fee assignment not found');

    if (data.feeStructureId) {
      const structure = await this.feeStructModel.findOne({ _id: data.feeStructureId, schoolSlug }).lean();
      if (!structure) throw new BadRequestException('Fee structure not found');
      assignment.feeStructureId = data.feeStructureId as any;
      assignment.feeStructureName = structure.name;
    }
    if (data.academicYear) assignment.academicYear = data.academicYear;
    if (data.effectiveFrom) assignment.effectiveFrom = new Date(data.effectiveFrom);
    if ('effectiveTo' in data) assignment.effectiveTo = data.effectiveTo ? new Date(data.effectiveTo) : undefined as any;
    if ('notes' in data) assignment.notes = data.notes || undefined as any;
    await assignment.save();
    return assignment.toObject();
  }

  async deleteStudentFeeAssignment(id: string, schoolSlug: string) {
    const assignment = await this.studentFeeAssignmentModel.findOneAndUpdate(
      { _id: id, schoolSlug }, { $set: { isActive: false, replacedAt: new Date() } },
    );
    if (!assignment) throw new NotFoundException('Fee assignment not found');
    return { message: 'Fee assignment removed' };
  }

  /** Bulk variant of deleteStudentFeeAssignment - the "select rows, then
   * delete" action behind the Assign Fee table's checkbox column. Same
   * soft-delete shape as the single-id version (isActive:false,
   * replacedAt), just applied via $in instead of looping one at a time -
   * looping would work too, but a single updateMany is both faster and
   * avoids a partial-failure state where some of N selected rows are
   * removed and others aren't for no visible reason. */
  async bulkDeleteStudentFeeAssignments(ids: string[], schoolSlug: string) {
    if (!Array.isArray(ids) || ids.length === 0) throw new BadRequestException('No assignments selected');
    const result = await this.studentFeeAssignmentModel.updateMany(
      { _id: { $in: ids }, schoolSlug },
      { $set: { isActive: false, replacedAt: new Date() } },
    );
    return { removed: result.modifiedCount };
  }

  // ============================================================
  // CHALLAN / INVOICE GENERATION ENGINE
  // Bridges Fee Structure (pricing per class/section) + Fee Assignments
  // (discounts/scholarships per student/family/class/section/campus)
  // into real, per-student Invoice (challan) records for a given month.
  // Idempotent: re-running for the same student+month+academicYear will
  // not create duplicates.
  // ============================================================
  async generateInvoices(schoolSlug: string, params: {
    month: string;
    academicYear: string;
    scopeType?: 'all' | 'class' | 'section' | 'campus' | 'student';
    scopeValue?: string;
    createdBy?: string;
    dryRun?: boolean;
  }) {
    const { month, academicYear, scopeType = 'all', scopeValue, createdBy, dryRun = false } = params;
    if (!month) throw new BadRequestException('month is required (e.g. 2026-03)');
    if (!academicYear) throw new BadRequestException('academicYear is required');

    const studentMatch: any = { schoolSlug, status: 'active' };
    if (scopeType === 'class' && scopeValue) {
      studentMatch.currentGrade = scopeValue;
    } else if (scopeType === 'section' && scopeValue) {
      const [g, s] = scopeValue.split('::');
      studentMatch.currentGrade = g;
      if (s) studentMatch.currentSection = s;
    } else if (scopeType === 'student' && scopeValue) {
      studentMatch._id = new Types.ObjectId(scopeValue);
    } else if (scopeType === 'campus' && scopeValue) {
      const campus = await this.campusModel.findOne({ schoolSlug, name: scopeValue }).lean();
      if (!campus) return { dryRun, created: 0, willCreate: 0, skipped: 0, skippedAlreadyBilled: 0, skippedNoMatch: 0, skippedStudents: [], noMatchBreakdown: [], skippedAmbiguousMatch: 0, ambiguousMatchBreakdown: [], errors: [`Campus "${scopeValue}" not found`], totalStudents: 0 };
      studentMatch.campusId = String((campus as any)._id);
    }

    const students = await this.studentModel.find(studentMatch).lean();

    // Named, per-student detail for every skip - "16 already billed" tells
    // an admin nothing about WHICH 16 or whether that's actually correct;
    // this is what actually answers "some students are being skipped or
    // showing as already billed" instead of leaving it a mystery count.
    const skippedStudents: { name: string; grade: string; reason: string; detail?: string }[] = [];

    // studentMatch above hard-requires status:'active', so a student whose
    // status is anything else (inactive/graduated/transferred/expelled/
    // on_leave/academic_gap - see student.schema.ts) is excluded from
    // `students` before this function's own skip-diagnostics loop even
    // starts - with zero trace anywhere in skippedStudents/errors. An
    // admin bulk-generating for a whole class had no way to tell "this
    // student wasn't billed because of their status" apart from one that
    // genuinely has no matching fee structure - both looked identical
    // (just absent). Surfacing it the same way as every other skip reason.
    const { status: _activeOnly, ...scopeMatchOnly } = studentMatch;
    const inactiveStudents = await this.studentModel.find({ ...scopeMatchOnly, status: { $ne: 'active' } })
      .select('firstName lastName currentGrade currentSection status').lean();
    for (const s of inactiveStudents as any[]) {
      skippedStudents.push({
        name: `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Unnamed student',
        grade: `${s.currentGrade || 'Unknown'}${s.currentSection ? ' - ' + s.currentSection : ''}`,
        reason: 'inactive_status',
        detail: `Student status is "${s.status}", not "active" - not billed. If this is wrong, correct the student's status in Student 360 first.`,
      });
    }

    if (students.length === 0 && inactiveStudents.length === 0) return { dryRun, created: 0, willCreate: 0, skipped: 0, skippedAlreadyBilled: 0, skippedNoMatch: 0, skippedStudents: [], noMatchBreakdown: [], skippedAmbiguousMatch: 0, ambiguousMatchBreakdown: [], errors: ['No matching active students found for this scope'], totalStudents: 0 };
    if (students.length === 0) return { dryRun, created: 0, willCreate: 0, skipped: skippedStudents.length, skippedAlreadyBilled: 0, skippedNoMatch: 0, skippedStudents, noMatchBreakdown: [], skippedAmbiguousMatch: 0, ambiguousMatchBreakdown: [], errors: [], totalStudents: 0 };

    const [feeStructures, assignments, discountPrograms, campuses, studentFeeAssignments] = await Promise.all([
      // Match on isActive + grade/section/campus only, not academicYear.
      // FeeStructure.academicYear reflects whatever year happened to be
      // "current" at creation time (which, for structures made before the
      // Academic Year system existed, is stale) - a class's pricing is a
      // current-state catalog, not something that needs a fresh record
      // every year, so requiring an exact year match here just silently
      // produced zero matches.
      this.feeStructModel.find({ schoolSlug, isActive: true }).lean(),
      this.feeAssignmentModel.find({ schoolSlug, isActive: true }).lean(),
      this.discountProgramModel.find({ schoolSlug, isActive: true }).lean(),
      this.campusModel.find({ schoolSlug }).lean(),
      // Explicit per-student fee-structure assignments (see FEE-01/FEE-02) -
      // when a student has one covering this month, it takes over from the
      // grade/section/campus auto-match entirely, which is exactly what
      // lets two students in the identical class bill from different
      // structures.
      this.studentFeeAssignmentModel.find({ schoolSlug, isActive: true, academicYear }).lean(),
    ]);
    const programById = new Map(discountPrograms.map((p: any) => [String(p._id), p]));
    const campusIdToName = new Map(campuses.map((c: any) => [String(c._id), c.name]));
    const feeStructureById = new Map(feeStructures.map((fs: any) => [String(fs._id), fs]));
    // An explicit StudentFeeAssignment can (and routinely does, e.g. a
    // grandfathered student kept on last year's pricing) point at a
    // FeeStructure that's since been deactivated - assignFeeStructure()
    // never required isActive at assignment time, only existence. The
    // `isActive: true` fetch above is the current-catalog pool for the
    // auto-match fallback; an assignment's own referenced structure must
    // resolve regardless of that flag, or every grandfathered student
    // silently falls through to the (wrong) auto-match or no match at all.
    const assignedStructureIds = [...new Set((studentFeeAssignments as any[]).map(a => String(a.feeStructureId)))]
      .filter(id => !feeStructureById.has(id));
    if (assignedStructureIds.length > 0) {
      const assignedStructures = await this.feeStructModel.find({ _id: { $in: assignedStructureIds }, schoolSlug }).lean();
      for (const fs of assignedStructures) feeStructureById.set(String((fs as any)._id), fs);
    }
    const studentFeeAssignmentsByStudent = new Map<string, any[]>();
    for (const a of studentFeeAssignments as any[]) {
      const key = String(a.studentId);
      (studentFeeAssignmentsByStudent.get(key) ?? studentFeeAssignmentsByStudent.set(key, []).get(key)!).push(a);
    }
    const now = new Date();
    // Anchor "which billing month is this" to the middle of the requested
    // month rather than the real current date, so generating (or
    // regenerating) a challan for a past or future month still correctly
    // picks the assignment that was/will be in force THEN, not whichever
    // happens to be active today.
    const [billYear, billMonthNum] = month.split('-').map(Number);
    const billingMonthAnchor = billYear && billMonthNum ? new Date(billYear, billMonthNum - 1, 15) : now;

    // Batch-fetch which students already have an invoice for this month -
    // one query for the whole run instead of one findOne() per student.
    // With ~179 students, the per-student version meant ~179 sequential
    // DB round-trips, easily timing out the request (the same class of
    // bug already found once before in the bulk student import).
    const existingInvoices = await this.invoiceModel
      .find({ schoolSlug, month, academicYear, isDeleted: { $ne: true } },
        { studentId: 1, paidAmount: 1, status: 1, totalDiscount: 1, 'items.feeHead': 1, 'items.netAmount': 1, 'items.amount': 1 })
      .lean();
    const alreadyInvoiced = new Set(existingInvoices.map((inv: any) => String(inv.studentId)));
    const existingInvoiceByStudent = new Map(existingInvoices.map((inv: any) => [String(inv.studentId), inv]));

    // Arrears — every OTHER still-outstanding invoice this student has,
    // from any earlier billing month, carried forward as its own line on
    // the new challan (see drawChallanPage) instead of silently never
    // appearing anywhere except the Receivables ledger. Batch-fetched
    // once for the whole run (same reasoning as existingInvoices above -
    // ~179 students means ~179 round-trips otherwise). Excludes THIS
    // month - an invoice being generated/resynced never counts as its
    // own arrears - and excludes isDeleted/cancelled/waived invoices,
    // which carry no real debt.
    // rolledForwardInto: null excludes an invoice whose balance was
    // already carried forward onto a PREVIOUS later invoice (e.g. July's
    // balance rolled into August) - without this, generating September
    // would pull July's balance in a second time (once directly, once via
    // August's own arrears line, which already includes it), inflating
    // the arrears total with the same debt counted twice over.
    const arrearsInvoices = await this.invoiceModel
      .find(
        { schoolSlug, studentId: { $in: students.map((s: any) => s._id) }, month: { $ne: month }, isDeleted: { $ne: true }, status: { $nin: ['cancelled', 'waived'] }, balanceDue: { $gt: 0 }, rolledForwardInto: null },
        { studentId: 1, balanceDue: 1 },
      )
      .lean();
    const arrearsByStudent = new Map<string, number>();
    const arrearsSourceInvoiceIdsByStudent = new Map<string, string[]>();
    for (const inv of arrearsInvoices as any[]) {
      const key = String(inv.studentId);
      arrearsByStudent.set(key, (arrearsByStudent.get(key) || 0) + (inv.balanceDue || 0));
      (arrearsSourceInvoiceIdsByStudent.get(key) ?? arrearsSourceInvoiceIdsByStudent.set(key, []).get(key)!).push(String(inv._id));
    }

    // A Fee Structure whose frequency is "Annually"/"One-time" bills
    // exactly once per academic year, not every month - the structure's
    // own frequency field (FeeStructure.frequency) previously had zero
    // effect on billing, so an annual fee collected in August reappeared
    // again on every later month's challan. Batched once for the whole
    // run (same reasoning as existingInvoices/arrearsInvoices above):
    // finds every (student, feeStructureId) pair that already has a
    // non-deleted invoice line item from a non-recurring structure in
    // ANY other month this academic year, so this month's item-building
    // loop below can skip re-adding it. `month: { $ne: month }` excludes
    // this exact month's own (possibly already-existing, resync-eligible)
    // invoice, so resyncing August's own challan never strips its own
    // annual-fee line.
    const nonRecurringFrequencies = new Set(['annually', 'annual', 'one-time', 'one time', 'onetime', 'once']);
    const isNonRecurringFrequency = (freq: any) => nonRecurringFrequencies.has(String(freq || '').trim().toLowerCase());
    const nonRecurringStructureIds = feeStructures.filter((fs: any) => isNonRecurringFrequency(fs.frequency)).map((fs: any) => fs._id);
    const alreadyBilledNonRecurring = new Set<string>(); // `${studentId}::${feeStructureId}`
    if (nonRecurringStructureIds.length > 0) {
      const priorNonRecurringInvoices = await this.invoiceModel
        .find(
          { schoolSlug, academicYear, month: { $ne: month }, isDeleted: { $ne: true }, 'items.feeStructureId': { $in: nonRecurringStructureIds } },
          { studentId: 1, 'items.feeStructureId': 1 },
        )
        .lean();
      const nonRecurringIdStrings = new Set(nonRecurringStructureIds.map((id: any) => String(id)));
      for (const inv of priorNonRecurringInvoices as any[]) {
        for (const it of (inv as any).items || []) {
          if (it.feeStructureId && nonRecurringIdStrings.has(String(it.feeStructureId))) {
            alreadyBilledNonRecurring.add(`${inv.studentId}::${it.feeStructureId}`);
          }
        }
      }
    }

    // Bus-route and hostel-bed fees for this month, batched once for the run.
    const campusChargesByStudent = await this.loadCampusCharges(schoolSlug, students.map((s: any) => s._id), month);

    let created = 0, skippedAlreadyBilled = 0, skippedNoMatch = 0, skippedAmbiguousMatch = 0, discountsSynced = 0;
    const errors: string[] = [];
    // Keyed by the same display string as `key` below, but carrying the raw
    // grade/section too - so the frontend can offer a one-click "reassign a
    // Fee Structure to this class" action instead of just a count with
    // nothing actionable about it.
    const gradesWithNoMatch = new Map<string, { grade: string; section: string; count: number }>();
    const gradesWithAmbiguousMatch = new Map<string, { grade: string; section: string; count: number }>();

    for (const student of students) {
      try {
        // A student who already has an invoice for this month is normally
        // skipped outright (idempotency). The one exception: an UNPAID
        // invoice (nothing collected against it yet - status neither
        // 'paid' nor 'partial') whose discount would compute differently
        // today than it did at generation time - e.g. a discount/scholarship
        // (see DiscountProgram/FeeAssignment - item 36) was assigned to this
        // student AFTER "Generate Challan" already ran once. In that one
        // case only, we resync the existing invoice's items/discount below
        // instead of silently leaving the stale, undiscounted challan in
        // place - never touching an invoice with money already against it.
        const existingInvoiceForStudent = existingInvoiceByStudent.get(String(student._id));
        const canResyncDiscount = !!existingInvoiceForStudent && canResyncInvoiceDiscount(existingInvoiceForStudent);
        const studentDisplayName = `${(student as any).firstName || ''} ${(student as any).lastName || ''}`.trim() || 'Unnamed student';
        const studentDisplayGrade = `${(student as any).currentGrade || 'Unknown'}${(student as any).currentSection ? ' - ' + (student as any).currentSection : ''}`;
        if (alreadyInvoiced.has(String(student._id)) && !canResyncDiscount) {
          skippedAlreadyBilled++;
          skippedStudents.push({
            name: studentDisplayName, grade: studentDisplayGrade, reason: 'already_billed',
            detail: `Already has an invoice for ${month}${existingInvoiceForStudent?.status ? ` (${existingInvoiceForStudent.status})` : ''} - delete/revert it first if this is wrong.`,
          });
          continue;
        }

        const studentCampusName = campusIdToName.get(String((student as any).campusId)) || '';

        // Explicit assignment (see FEE-01/FEE-02) wins outright when one
        // covers this billing month - falls back to the class/section/
        // campus auto-match only when the student has no explicit
        // assignment in force, so a school that never touches "Assign Fee"
        // sees zero behaviour change.
        const explicitAssignments = (studentFeeAssignmentsByStudent.get(String(student._id)) || []).filter((a: any) =>
          new Date(a.effectiveFrom) <= billingMonthAnchor && (!a.effectiveTo || new Date(a.effectiveTo) >= billingMonthAnchor));

        const key = `${(student as any).currentGrade || 'Unknown'}${(student as any).currentSection ? ' - ' + (student as any).currentSection : ''}`;
        let applicableStructures: any[];
        if (explicitAssignments.length > 0) {
          applicableStructures = explicitAssignments.map((a: any) => feeStructureById.get(String(a.feeStructureId))).filter(Boolean);
        } else {
          // A class's fee structure is a single current-state catalog, not
          // something that bills additively across every structure ever
          // created for that grade/section - see fee-structure-match.util.ts.
          // Narrowed first by effectiveFrom/effectiveTo (a field this exact
          // matching step previously ignored entirely, despite the schema
          // fully supporting it), then, if more than one candidate still
          // ties, by specificity/recency. A genuine unresolved tie is never
          // silently summed into one invoice - it's reported below so the
          // school can deactivate the stale structure(s).
          // sameGrade/sameSection (not strict ===) - a Grade/Section
          // rename in Organization Setup never cascades to the FeeStructure's
          // own grade/section snapshot (confirmed: no rename-cascade exists
          // anywhere), so an exact-string match broke the moment a class was
          // renamed, even though the "same" class/fee structure still exist.
          // This tolerates the case/format drift (not a true rename to a
          // different name) that's the overwhelming majority of that drift.
          const gradeSectionCampusMatch = feeStructures.filter((fs: any) =>
            sameGrade(fs.grade, (student as any).currentGrade) &&
            (!fs.section || sameSection(fs.section, (student as any).currentSection)) &&
            (!fs.campus || fs.campus === studentCampusName)
          );
          applicableStructures = pickApplicableFeeStructures(gradeSectionCampusMatch, billingMonthAnchor);
          // More than one equally-specific match is only a genuine,
          // unresolved ambiguity when the tied structures actually overlap
          // on a fee head (see structuresAreComplementary) - a school
          // billing e.g. Monthly Tuition Fee from one structure and
          // Admission Fee from another, both for the same grade, is
          // complementary, not a conflict, and bills from both (the loop
          // below already iterates every structure in applicableStructures).
          if (applicableStructures.length > 1 && !structuresAreComplementary(applicableStructures)) {
            skippedAmbiguousMatch++;
            const prevAmb = gradesWithAmbiguousMatch.get(key);
            gradesWithAmbiguousMatch.set(key, { grade: (student as any).currentGrade || 'Unknown', section: (student as any).currentSection || '', count: (prevAmb?.count || 0) + 1 });
            const structureNames = applicableStructures.map((fs: any) => `"${fs.name}"`).join(', ');
            errors.push(`${studentDisplayName}: ${applicableStructures.length} equally-specific active fee structures match ${key} for this billing month (${structureNames}) - deactivate the stale one(s) in Fee Structures, or assign this student a fee structure explicitly.`);
            skippedStudents.push({
              name: studentDisplayName, grade: studentDisplayGrade, reason: 'ambiguous_match',
              detail: `${applicableStructures.length} equally-specific fee structures match: ${structureNames}`,
            });
            continue;
          }
        }
        if (applicableStructures.length === 0) {
          skippedNoMatch++;
          const prevNoMatch = gradesWithNoMatch.get(key);
          gradesWithNoMatch.set(key, { grade: (student as any).currentGrade || 'Unknown', section: (student as any).currentSection || '', count: (prevNoMatch?.count || 0) + 1 });
          skippedStudents.push({
            name: studentDisplayName, grade: studentDisplayGrade, reason: 'no_match',
            detail: `No active Fee Structure defined for ${key}.`,
          });
          continue;
        }

        const studentAssignments = assignments.filter((a: any) => {
          if (a.effectiveFrom && new Date(a.effectiveFrom) > billingMonthAnchor) return false;
          if (a.effectiveTo && new Date(a.effectiveTo) < billingMonthAnchor) return false;
          if (a.targetType === 'student') return a.targetValue === String(student._id);
          if (a.targetType === 'family') return (student as any).familyId && a.targetValue === String((student as any).familyId);
          if (a.targetType === 'class') return a.targetValue === (student as any).currentGrade;
          if (a.targetType === 'section') return a.targetValue === `${(student as any).currentGrade}::${(student as any).currentSection}`;
          if (a.targetType === 'campus') return a.targetValue === studentCampusName;
          return false;
        });

        const items: any[] = [];
        let dueDay = 10;
        let lateFine = 0;

        for (const fs of applicableStructures) {
          // Annual/one-time structure already billed to this student
          // earlier in this academic year - skip it entirely for this
          // month (not just its items) so a now-irrelevant structure's
          // dueDay/lateFeeAmount also doesn't leak into this invoice.
          if (isNonRecurringFrequency(fs.frequency) && alreadyBilledNonRecurring.has(`${student._id}::${fs._id}`)) {
            continue;
          }
          if (fs.dueDay) dueDay = fs.dueDay;
          if (fs.lateFeeAmount) lateFine += fs.lateFeeAmount;
          for (const item of (fs.items || [])) {
            const baseAmount = item.amount || 0;
            let discount = 0;
            // Each contributing discount is recorded with its own label (the
            // DiscountProgram's name, or the assignment's own note for a
            // custom one-off) so the challan can print "Sibling Discount:
            // -2,500" as its own line instead of one unlabeled lump sum -
            // see pdf.service.ts's drawChallanPage.
            const breakdown: { label: string; amount: number }[] = [];
            for (const a of studentAssignments) {
              // Both feeHeadName (discount assignment) and item.feeHead (Fee
              // Structure) were free-text fields until the frontend fix for
              // this bug - an assignment created before that (e.g.
              // "Tuition Fee " vs "Tuition Fee") would otherwise silently
              // never match and the discount would compute as 0 with no
              // error anywhere. Trimmed + case-insensitive compare here is
              // the safety net for exactly that already-saved mismatch.
              if (a.feeHeadName && a.feeHeadName.trim().toLowerCase() !== String(item.feeHead || '').trim().toLowerCase()) continue;
              let valueType = a.overrideValueType, value = a.overrideValue, maxAmount: number | undefined;
              let label = a.notes?.trim() || 'Custom Discount';
              if (a.discountProgramId) {
                const program = programById.get(String(a.discountProgramId));
                if (!program) continue;
                valueType = program.valueType; value = program.value; maxAmount = program.maxAmount;
                label = program.name;
              }
              let thisDiscount = valueType === 'percentage' ? (baseAmount * (value || 0)) / 100 : (value || 0);
              if (maxAmount != null) thisDiscount = Math.min(thisDiscount, maxAmount);
              if (thisDiscount > 0) {
                discount += thisDiscount;
                breakdown.push({ label, amount: Math.round(thisDiscount) });
              }
            }
            // Structure-level default discount (see FeeStructure.defaultDiscountType/
            // defaultDiscountValue) - a simple, optional discount that applies to
            // every invoice this structure generates, distinct from and stacked
            // on top of the per-student DiscountProgram/override discounts above.
            // 'none' (the default for every pre-existing structure) contributes 0.
            let structureDiscount = 0;
            if (fs.defaultDiscountType === 'percent') {
              structureDiscount = (baseAmount * (fs.defaultDiscountValue || 0)) / 100;
            } else if (fs.defaultDiscountType === 'flat') {
              structureDiscount = fs.defaultDiscountValue || 0;
            }
            if (structureDiscount > 0) {
              discount += structureDiscount;
              breakdown.push({ label: 'Structure Discount', amount: Math.round(structureDiscount) });
            }
            const cappedDiscount = Math.min(discount, baseAmount); // never let stacked discounts exceed the item itself
            // If capping actually reduced the total, scale every labeled
            // entry down proportionally so the printed breakdown always
            // sums to exactly what was deducted - never more.
            const finalBreakdown = cappedDiscount < discount && discount > 0
              ? breakdown.map((b) => ({ label: b.label, amount: Math.round(b.amount * (cappedDiscount / discount)) }))
              : breakdown;
            items.push({
              description: `${fs.name}${fs.section ? ` (${fs.grade} - ${fs.section})` : ` (${fs.grade})`}`,
              amount: baseAmount,
              discount: Math.round(cappedDiscount),
              discountBreakdown: finalBreakdown,
              netAmount: Math.round(baseAmount - cappedDiscount),
              feeStructureId: fs._id,
              feeHead: item.feeHead,
            });
          }
        }

        // Transport and hostel fees bill alongside the class fee structure,
        // before tax/arrears so they are taxed and totalled like any other
        // fee head. No discounts apply to them.
        const campusCharges = campusChargesByStudent.get(String(student._id)) || [];
        items.push(...campusCharges);

        const subtotal = items.reduce((a, i) => a + i.amount, 0);
        const totalDiscount = items.reduce((a, i) => a + i.discount, 0);
        const netBeforeTax = subtotal - totalDiscount;

        // Phase 3 — auto-resolve sales tax the same way createInvoice does.
        const { taxAmount: totalTax, taxTemplate } = await this.computeSalesTax(
          schoolSlug, 'fee', { grade: (student as any).currentGrade, campus: studentCampusName }, netBeforeTax,
        );

        // Arrears — added AFTER tax is resolved so it's never taxed again
        // (it was already taxed, if applicable, on the original invoice(s)
        // it carries forward from). Shown as its own particulars line on
        // the challan (see drawChallanPage), not silently folded into an
        // existing fee head where a parent could mistake it for this
        // month's actual tuition.
        const arrears = Math.round((arrearsByStudent.get(String(student._id)) || 0) * 100) / 100;
        if (arrears > 0) {
          items.push({
            description: 'Arrears (Previous Outstanding Dues)',
            amount: arrears,
            discount: 0,
            discountBreakdown: [],
            netAmount: arrears,
            feeStructureId: null,
            feeHead: 'arrears',
          });
        }
        // Recomputed after the arrears push so subtotal/items stay in sync
        // (an auditor adding up `items` should get exactly `subtotal`) -
        // totalDiscount is unaffected since arrears always carries 0 discount.
        const subtotalWithArrears = subtotal + arrears;
        const totalAmount = Math.round((netBeforeTax + totalTax + arrears) * 100) / 100;

        if (canResyncDiscount) {
          // This student already has an unpaid invoice this month - only
          // touch it if the freshly-computed discount actually differs
          // (a program/assignment created after the original generation)
          // OR real arrears now exist that this invoice was generated
          // before and so never carried forward - otherwise leave it
          // alone exactly like the old skip behaviour.
          const alreadyHasArrearsLine = (existingInvoiceForStudent!.items || []).some((it: any) => it.feeHead === 'arrears');
          const arrearsNowApply = arrears > 0 && !alreadyHasArrearsLine;
          // A bus seat or hostel bed allocated (or removed, or re-priced)
          // after the challan was generated - picked up by re-running
          // Generate, same as a late discount.
          const campusChargesChanged = campusChargeTotal(existingInvoiceForStudent!.items) !== campusChargeTotal(campusCharges);
          if (!discountActuallyChanged(totalDiscount, existingInvoiceForStudent!.totalDiscount || 0) && !arrearsNowApply && !campusChargesChanged) {
            skippedAlreadyBilled++;
            continue;
          }
          if (dryRun) { discountsSynced++; continue; }

          const invoiceDoc = await this.invoiceModel.findOne({ _id: existingInvoiceForStudent!._id, schoolSlug });
          if (!invoiceDoc) { skippedAlreadyBilled++; continue; }
          // Reverse the original fee_invoice posting before re-posting with
          // the new totals - never mutate a posted journal entry in place
          // (see reverseLedgerForSource/reversePayment convention).
          await this.reverseLedgerForSource(
            schoolSlug, 'fee_invoice', String(invoiceDoc._id),
            `Invoice ${invoiceDoc.invoiceNumber} resynced - ${arrearsNowApply ? 'arrears carried forward' : campusChargesChanged ? 'transport/hostel fee changed after original generation' : 'discount/scholarship assigned after original generation'}`,
            createdBy,
          );
          invoiceDoc.items = items as any;
          invoiceDoc.subtotal = subtotalWithArrears;
          invoiceDoc.totalDiscount = totalDiscount;
          invoiceDoc.totalTax = totalTax;
          invoiceDoc.totalAmount = totalAmount;
          invoiceDoc.balanceDue = totalAmount - (invoiceDoc.paidAmount || 0);
          invoiceDoc.lateFine = lateFine;
          await invoiceDoc.save();
          await this.postFeeInvoiceJournal(schoolSlug, invoiceDoc, taxTemplate);
          if (arrearsNowApply) {
            const sourceIds = arrearsSourceInvoiceIdsByStudent.get(String(student._id)) || [];
            if (sourceIds.length) await this.invoiceModel.updateMany({ _id: { $in: sourceIds }, schoolSlug }, { $set: { rolledForwardInto: invoiceDoc._id } });
          }
          discountsSynced++;
          continue;
        }

        // Dry-run: we've already run the full matching/eligibility logic
        // above (explicit assignment vs auto-match, discounts, tax) so the
        // willCreate/skipped counts and noMatchBreakdown are exactly what a
        // real run would produce - we just stop short of persisting
        // anything, so nothing below this point (Invoice.save, GL posting)
        // ever runs in dry-run mode.
        if (dryRun) { created++; continue; }

        const [y, m] = month.split('-').map(Number);
        const dueDate = y && m ? new Date(y, m - 1, Math.min(dueDay, 28)) : undefined;

        const invoice = new this.invoiceModel({
          type: 'fee',
          studentId: student._id,
          studentName: studentFullName(student as any),
          grade: (student as any).currentGrade,
          section: (student as any).currentSection,
          campus: studentCampusName || undefined,
          campusId: (student as any).campusId ? (() => { try { return new Types.ObjectId((student as any).campusId); } catch { return null; } })() : null,
          month, academicYear,
          items, subtotal: subtotalWithArrears, totalDiscount, totalTax, totalAmount,
          balanceDue: totalAmount,
          status: 'sent',
          dueDate,
          lateFine,
          createdBy,
          schoolSlug,
        });
        await invoice.save();
        await this.postFeeInvoiceJournal(schoolSlug, invoice, taxTemplate);
        if (arrears > 0) {
          const sourceIds = arrearsSourceInvoiceIdsByStudent.get(String(student._id)) || [];
          if (sourceIds.length) await this.invoiceModel.updateMany({ _id: { $in: sourceIds }, schoolSlug }, { $set: { rolledForwardInto: invoice._id } });
        }
        created++;
      } catch (err: any) {
        const name = `${(student as any).firstName || ''} ${(student as any).lastName || ''}`.trim() || 'Unnamed student';
        errors.push(`${name}: ${err.message}`);
        // A thrown exception (tax resolution failure, a bad ObjectId, etc.)
        // used to just vanish into the `errors` array - which the frontend
        // confirm dialog never actually rendered, so this student silently
        // dropped out of `willCreate` with zero visible explanation. Now
        // counted and named exactly like every other skip reason.
        skippedStudents.push({
          name, grade: `${(student as any).currentGrade || 'Unknown'}${(student as any).currentSection ? ' - ' + (student as any).currentSection : ''}`,
          reason: 'error', detail: err.message,
        });
      }
    }

    return {
      dryRun,
      created: dryRun ? 0 : created,
      willCreate: dryRun ? created : created,
      // Item 36: invoices whose discount was resynced because a discount/
      // scholarship was assigned to the student AFTER their challan was
      // originally generated (only ever touches unpaid invoices - see
      // canResyncDiscount above).
      discountsSynced: dryRun ? 0 : discountsSynced,
      willSyncDiscounts: dryRun ? discountsSynced : discountsSynced,
      skipped: skippedAlreadyBilled + skippedNoMatch + skippedAmbiguousMatch + skippedStudents.filter((s) => s.reason === 'error' || s.reason === 'inactive_status').length,
      skippedStudents,
      skippedAlreadyBilled,
      skippedNoMatch,
      // `grade` stays the existing display string (e.g. "GRADE-1 - Grade 1B")
      // for backward compatibility; `rawGrade`/`rawSection` are the actual
      // field values, added so the frontend can offer a one-click
      // "reassign a Fee Structure to this class" action instead of just a
      // count with nothing actionable about it.
      noMatchBreakdown: Array.from(gradesWithNoMatch.entries()).map(([grade, v]) => ({ grade, count: v.count, rawGrade: v.grade, rawSection: v.section })),
      skippedAmbiguousMatch,
      ambiguousMatchBreakdown: Array.from(gradesWithAmbiguousMatch.entries()).map(([grade, v]) => ({ grade, count: v.count, rawGrade: v.grade, rawSection: v.section })),
      errors,
      totalStudents: students.length,
    };
  }

  /**
   * Why does this student's Fee Ledger (Student 360, parent app) show zero
   * invoices? An empty ledger is ambiguous on its own - it looks identical
   * whether the student genuinely has nothing to owe or was simply never
   * billed, and nothing anywhere told an admin which. Runs the exact same
   * eligibility check generateInvoices uses (explicit StudentFeeAssignment,
   * else grade/section/campus auto-match against active FeeStructures) so
   * the diagnosis is never out of sync with what actually determines
   * billing. Read-only - never creates or changes anything.
   */
  async diagnoseNoInvoices(schoolSlug: string, studentId: string) {
    const student: any = await this.studentModel.findOne({ _id: studentId, schoolSlug }).lean();
    if (!student) return { reason: 'student_not_found', detail: 'Student record not found in this school.' };

    if (student.status !== 'active') {
      return {
        reason: 'inactive_status',
        detail: `Student status is "${student.status}", not "active" - invoices are only ever generated for active students. Correct the status in Student 360 first if this is wrong.`,
      };
    }

    // Student.campusId is a free-form string (not an ObjectId-typed field -
    // see student.schema.ts), so it can legitimately hold a value that
    // isn't a valid Mongo ObjectId (blank, a stale/legacy value, or data
    // imported before campuses existed here). findById() on an invalid id
    // rejects rather than resolving to null, which - unguarded - took down
    // this ENTIRE diagnosis (and therefore the whole Fee Ledger response,
    // since nothing here was wrapped in try/catch) for every such student
    // instead of just leaving the campus name blank for them.
    const campusId = student.campusId && Types.ObjectId.isValid(student.campusId) ? student.campusId : null;
    const [feeStructures, campus, explicitAssignments] = await Promise.all([
      this.feeStructModel.find({ schoolSlug, isActive: true }).lean(),
      campusId ? this.campusModel.findById(campusId).lean() : null,
      this.studentFeeAssignmentModel.find({ schoolSlug, studentId, isActive: true }).sort({ effectiveFrom: -1 }).lean(),
    ]);
    const studentCampusName = (campus as any)?.name || '';
    const now = new Date();
    const activeAssignment = (explicitAssignments as any[]).find((a: any) =>
      new Date(a.effectiveFrom) <= now && (!a.effectiveTo || new Date(a.effectiveTo) >= now));

    let applicableStructures: any[];
    if (activeAssignment) {
      applicableStructures = [activeAssignment].map((a: any) => feeStructures.find((fs: any) => String(fs._id) === String(a.feeStructureId))).filter(Boolean);
      // The assignment's own referenced structure may since have been
      // deactivated (assignFeeStructure never required isActive at
      // assignment time) - fall back to a direct lookup so this doesn't
      // read as "no fee structure" when one genuinely is assigned.
      if (applicableStructures.length === 0) {
        const assignedStructure = await this.feeStructModel.findOne({ _id: activeAssignment.feeStructureId, schoolSlug }).lean();
        if (assignedStructure) applicableStructures = [assignedStructure];
      }
    } else {
      const gradeSectionCampusMatch = feeStructures.filter((fs: any) =>
        sameGrade(fs.grade, student.currentGrade) &&
        (!fs.section || sameSection(fs.section, student.currentSection)) &&
        (!fs.campus || fs.campus === studentCampusName));
      applicableStructures = pickApplicableFeeStructures(gradeSectionCampusMatch, now);
    }

    const classLabel = `${student.currentGrade || 'Unknown'}${student.currentSection ? ' - ' + student.currentSection : ''}`;
    if (applicableStructures.length === 0) {
      return {
        reason: 'no_fee_structure_assigned',
        detail: `No active Fee Structure matches ${classLabel}${studentCampusName ? ` at ${studentCampusName}` : ''}, and no Fee Structure is explicitly assigned to this student. Assign one in Finance → Fee Structures (or Assign Fee) before invoices can be generated.`,
      };
    }

    return {
      reason: 'not_yet_generated',
      detail: `${activeAssignment ? 'An explicit fee assignment' : `A matching Fee Structure for ${classLabel}`} is in place, but no invoice has been generated for this student yet - run Generate Invoices from Finance → Fees for the relevant month(s).`,
    };
  }

  /**
   * The "check every student, not just the one I noticed" version of
   * diagnoseNoInvoices above - every active student in scope who has never
   * had a single invoice (any month, any academic year), each with the
   * same reason a staff member would otherwise only discover one Student
   * 360 profile at a time. Optionally narrowed to one campus/grade/section,
   * since running this across an entire multi-campus school at once is
   * exactly the kind of admin task that needs to start scoped.
   */
  async getBillingGaps(schoolSlug: string, query: { campusId?: string; grade?: string; section?: string } = {}) {
    const studentFilter: any = { schoolSlug, status: 'active' };
    if (query.campusId) studentFilter.campusId = query.campusId;
    if (query.grade) studentFilter.currentGrade = query.grade;
    if (query.section) studentFilter.currentSection = query.section;

    const students = await this.studentModel.find(studentFilter)
      .select('firstName lastName rollNumber currentGrade currentSection campusId').lean();
    if (students.length === 0) return { totalChecked: 0, gaps: [] };

    const billedStudentIds = new Set(
      (await this.invoiceModel.find(
        { schoolSlug, studentId: { $in: students.map((s: any) => s._id) }, isDeleted: { $ne: true } },
        { studentId: 1 },
      ).lean()).map((inv: any) => String(inv.studentId)),
    );
    const neverBilled = students.filter((s: any) => !billedStudentIds.has(String(s._id)));
    if (neverBilled.length === 0) return { totalChecked: students.length, gaps: [] };

    const gaps = await Promise.all(neverBilled.map(async (s: any) => {
      // One student's bad data must never take down the whole report - see
      // the matching guard in students.controller.ts's getFeeStatement.
      let diagnosis: any;
      try {
        diagnosis = await this.diagnoseNoInvoices(schoolSlug, String(s._id));
      } catch (e: any) {
        diagnosis = { reason: 'error', detail: `Could not determine why: ${e?.message || 'unknown error'}` };
      }
      return {
        studentId: String(s._id),
        name: `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Unnamed student',
        rollNumber: s.rollNumber,
        grade: s.currentGrade, section: s.currentSection,
        ...diagnosis,
      };
    }));
    return { totalChecked: students.length, gaps };
  }

  /**
   * One-time repair for invoices generated BEFORE rolledForwardInto
   * existed - generateInvoices only sets it going forward, at the moment
   * an arrears line is created, so every already-existing invoice pair
   * (e.g. September's balance rolled into October's arrears line) is
   * still double-counted in every receivables/aging/dashboard total
   * until this runs once. Purely a backfill of that one field; never
   * touches balanceDue, status, items, or anything already posted to the
   * ledger. Safe to re-run - already-marked invoices are skipped.
   */
  async backfillRolledForwardInvoices(schoolSlug: string, dryRun = true) {
    const arrearsCarriers = await this.invoiceModel
      .find({ schoolSlug, isDeleted: { $ne: true }, 'items.feeHead': 'arrears' })
      .select('studentId month items')
      .lean();

    const fixes: { arrearsInvoiceId: string; studentId: string; sourceInvoiceIds: string[]; arrearsAmount: number; sourceTotal: number; amountMismatch: boolean }[] = [];
    for (const carrier of arrearsCarriers as any[]) {
      const arrearsLine = (carrier.items || []).find((it: any) => it.feeHead === 'arrears');
      if (!arrearsLine) continue;

      // Candidates: same student, strictly earlier month, still unpaid,
      // not already marked - exactly the pool generateInvoices itself
      // would have drawn the arrears amount from at the time.
      const candidates = await this.invoiceModel
        .find({
          schoolSlug, studentId: carrier.studentId, month: { $lt: carrier.month },
          isDeleted: { $ne: true }, status: { $nin: ['cancelled', 'waived'] },
          balanceDue: { $gt: 0 }, rolledForwardInto: null,
        })
        .select('balanceDue').lean();
      if (candidates.length === 0) continue;

      const sourceTotal = Math.round(candidates.reduce((a: number, c: any) => a + (c.balanceDue || 0), 0) * 100) / 100;
      // A partial payment made against an older invoice AFTER the newer
      // one was generated means its balanceDue has since drifted from
      // the amount actually baked into the arrears line - still marked
      // (the debt was always meant to be tracked via the newer invoice,
      // not doubly), just flagged so the amount mismatch is visible
      // rather than silently assumed correct.
      const amountMismatch = Math.abs(sourceTotal - arrearsLine.amount) > 1;

      fixes.push({
        arrearsInvoiceId: String(carrier._id), studentId: String(carrier.studentId),
        sourceInvoiceIds: candidates.map((c: any) => String(c._id)),
        arrearsAmount: arrearsLine.amount, sourceTotal, amountMismatch,
      });
    }

    if (!dryRun) {
      for (const fix of fixes) {
        await this.invoiceModel.updateMany(
          { _id: { $in: fix.sourceInvoiceIds }, schoolSlug },
          { $set: { rolledForwardInto: fix.arrearsInvoiceId } },
        );
      }
    }

    return {
      dryRun,
      invoicesFixed: dryRun ? 0 : fixes.reduce((a, f) => a + f.sourceInvoiceIds.length, 0),
      willFix: fixes.reduce((a, f) => a + f.sourceInvoiceIds.length, 0),
      mismatchCount: fixes.filter((f) => f.amountMismatch).length,
      fixes,
    };
  }

  /**
   * One-time repair for the mirror-image bug: softDeleteInvoice/
   * bulkDeleteInvoices previously never cleared rolledForwardInto on the
   * earlier invoice(s) a deleted invoice had absorbed, orphaning them -
   * invisible to Receivables/Defaulters (both exclude rolledForwardInto !=
   * null) forever, even though Parent Portal still shows them as payable
   * since it doesn't filter on that field. Finds every invoice whose
   * rolledForwardInto points at an invoice that is now deleted or gone
   * entirely, and un-rolls it. Safe to re-run; dryRun defaults to true.
   */
  async fixOrphanedRolledForwardInvoices(schoolSlug: string, dryRun = true) {
    const candidates = await this.invoiceModel
      .find({ schoolSlug, isDeleted: { $ne: true }, rolledForwardInto: { $ne: null } })
      .select('invoiceNumber studentName studentId month balanceDue rolledForwardInto')
      .lean();

    if (candidates.length === 0) return { dryRun, orphansFound: 0, orphansFixed: 0, orphans: [] };

    const targetIds = Array.from(new Set(candidates.map((c: any) => String(c.rolledForwardInto))));
    const liveTargets = await this.invoiceModel
      .find({ _id: { $in: targetIds }, isDeleted: { $ne: true } })
      .select('_id').lean();
    const liveTargetIds = new Set(liveTargets.map((t: any) => String(t._id)));

    const orphans = candidates.filter((c: any) => !liveTargetIds.has(String(c.rolledForwardInto)));

    if (!dryRun && orphans.length) {
      await this.invoiceModel.updateMany(
        { _id: { $in: orphans.map((o: any) => o._id) } },
        { $set: { rolledForwardInto: null } },
      );
    }

    return {
      dryRun,
      orphansFound: orphans.length,
      orphansFixed: dryRun ? 0 : orphans.length,
      orphans: orphans.map((o: any) => ({
        invoiceId: String(o._id), invoiceNumber: o.invoiceNumber, studentName: o.studentName,
        month: o.month, balanceDue: o.balanceDue,
      })),
    };
  }

  // ============================================================
  // PHASE 2 — VENDOR MASTER / ACCOUNTS PAYABLE (formal bills, terms,
  // partial payment), plus AR/AP aging, credit balance, and payment
  // period reports. This is additive to the existing simple Expense
  // spend-log, which is untouched. See the Odoo-standard finance build
  // plan doc.
  // ============================================================

  // ── Vendor master ─────────────────────────────────────────
  async getVendors(schoolSlug: string) {
    return this.vendorModel.find({ schoolSlug }).sort({ name: 1 });
  }

  async createVendor(data: any) {
    const vendor = new this.vendorModel(data);
    return vendor.save();
  }

  async updateVendor(id: string, schoolSlug: string, data: any) {
    const vendor = await this.vendorModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
    if (!vendor) throw new NotFoundException('Vendor not found');
    return vendor;
  }

  // ── Vendor Bills (Accounts Payable) ───────────────────────
  async getVendorBills(schoolSlug: string, query: any = {}) {
    const { page = 1, limit = 20, status, vendorId, from, to } = query;
    const { skip } = paged(page, limit);
    const filter: any = { schoolSlug };
    if (status) filter.status = status;
    if (vendorId) filter.vendorId = vendorId;
    if (from || to) { filter.billDate = {}; if (from) filter.billDate.$gte = new Date(from); if (to) filter.billDate.$lte = new Date(to); }
    const [data, total] = await Promise.all([
      this.vendorBillModel.find(filter).sort({ billDate: -1, createdAt: -1 }).skip(skip).limit(limit),
      this.vendorBillModel.countDocuments(filter),
    ]);
    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  // Posts Dr each line's account (+ auto-resolved purchase tax lines, or —
  // if the caller passes an explicit legacy `taxAmount` — folded onto the
  // first line's account, preserving exact Phase 2 behavior) / Cr Accounts
  // Payable (2000) for the tax-inclusive bill total. Every line carries
  // partnerType 'vendor' + the same vendorId/vendorName used by
  // recordVendorPayment, so getPartnerLedger produces one coherent
  // running balance per vendor across bills and payments.
  async createVendorBill(data: any) {
    const { schoolSlug, vendorId, lines = [] } = data;
    const explicitTaxAmount = Number(data.taxAmount || 0);
    if (!vendorId) throw new BadRequestException('vendorId is required');
    if (!lines.length) throw new BadRequestException('At least one bill line is required');
    for (const l of lines) {
      if (!l.accountCode) throw new BadRequestException('Every bill line requires an accountCode');
      if (!l.amount || Number(l.amount) <= 0) throw new BadRequestException('Every bill line requires a positive amount');
    }

    const vendor = await this.vendorModel.findOne({ _id: vendorId, schoolSlug });
    if (!vendor) throw new NotFoundException('Vendor not found');

    // Phase 3 — if the caller didn't pass an explicit flat taxAmount (Phase
    // 2 style), auto-resolve purchase tax per line via TaxRule/ItemTaxTemplate.
    // Explicit taxAmount always wins so existing Phase 2 callers are untouched.
    const lineTaxInfo: { accountCode: string; taxAmount: number; taxTemplateName: string }[] = [];
    if (!explicitTaxAmount) {
      for (const l of lines) {
        const { taxAmount: lineTax, taxTemplate } = await (async () => {
          const template = await this.resolveTaxForLine(schoolSlug, 'purchase', l.accountCode, { vendorId });
          if (!template) return { taxAmount: 0, taxTemplate: null as any };
          const amt = Number(l.amount || 0);
          const taxAmount = template.computationMethod === 'fixed'
            ? Math.round((template.rate || 0) * 100) / 100
            : Math.round(amt * (template.rate || 0)) / 100;
          return { taxAmount, taxTemplate: template };
        })();
        if (lineTax > 0) lineTaxInfo.push({ accountCode: taxTemplate.accountCode, taxAmount: lineTax, taxTemplateName: taxTemplate.name });
      }
    }
    const autoTaxAmount = Math.round(lineTaxInfo.reduce((a, t) => a + t.taxAmount, 0) * 100) / 100;
    const taxAmount = explicitTaxAmount || autoTaxAmount;

    const subtotal = lines.reduce((a: number, l: any) => a + Number(l.amount || 0), 0);
    const totalAmount = Math.round((subtotal + taxAmount) * 100) / 100;
    const billDate = data.billDate ? new Date(data.billDate) : new Date();

    let dueDate = data.dueDate ? new Date(data.dueDate) : null;
    if (!dueDate) {
      let dueDays = 0;
      const termId = data.paymentTermId || vendor.paymentTermId;
      if (termId) {
        const term = await this.paymentTermModel.findOne({ _id: termId, schoolSlug });
        if (term) dueDays = term.dueDays || 0;
      }
      dueDate = new Date(billDate);
      dueDate.setDate(dueDate.getDate() + dueDays);
    }

    // Phase 5 — multi-currency: only resolved when the caller passes a
    // currencyCode different from the school's base currency; otherwise
    // exchangeRate/baseCurrencyAmount stay undefined and every line below
    // posts at scale 1 (i.e. exactly as before Phase 5).
    let exchangeRate: number | undefined;
    let baseCurrencyAmount: number | undefined;
    const baseCurrency = await this.getBaseCurrencyCode(schoolSlug);
    const isForeign = !!data.currencyCode && data.currencyCode !== baseCurrency;
    if (isForeign) {
      exchangeRate = await this.getRateOn(schoolSlug, data.currencyCode, billDate);
      baseCurrencyAmount = Math.round(totalAmount * exchangeRate * 100) / 100;
    }
    const scale = isForeign ? (exchangeRate as number) : 1;

    const bill = new this.vendorBillModel({
      ...data,
      vendorName: vendor.name,
      billDate, dueDate,
      subtotal, taxAmount, totalAmount,
      paidAmount: 0, balanceDue: totalAmount,
      status: 'posted',
      schoolSlug,
      exchangeRate, baseCurrencyAmount,
    });
    await bill.save();

    try {
      // isForeign=false leaves every debit exactly as it was pre-Phase-5
      // (Number(l.amount||0), no rounding pass) — only the isForeign branch
      // introduces the currency conversion. The AP credit is always the sum
      // of the debit lines actually posted (rather than an independently
      // scaled totalAmount), so the entry balances exactly regardless of
      // any per-line rounding.
      const journalLines: any[] = lines.map((l: any) => ({
        accountCode: l.accountCode,
        debit: isForeign ? Math.round(Number(l.amount || 0) * scale * 100) / 100 : Number(l.amount || 0),
        costCenterName: l.costCenterName,
        partnerType: 'vendor', partnerId: String(vendor._id), partnerName: vendor.name,
      }));
      if (explicitTaxAmount > 0) {
        // Legacy Phase 2 behavior: fold the flat tax onto the first line's account.
        journalLines.push({
          accountCode: lines[0].accountCode,
          debit: isForeign ? Math.round(explicitTaxAmount * scale * 100) / 100 : explicitTaxAmount,
          partnerType: 'vendor', partnerId: String(vendor._id), partnerName: vendor.name,
        });
      } else {
        for (const t of lineTaxInfo) {
          journalLines.push({
            accountCode: t.accountCode,
            debit: isForeign ? Math.round(t.taxAmount * scale * 100) / 100 : t.taxAmount,
            partnerType: 'vendor', partnerId: String(vendor._id), partnerName: vendor.name,
            taxTemplateName: t.taxTemplateName,
          });
        }
      }
      const creditAmount = isForeign
        ? Math.round(journalLines.reduce((s, l) => s + (l.debit || 0), 0) * 100) / 100
        : totalAmount;
      journalLines.push({
        accountCode: '2000', credit: creditAmount,
        partnerType: 'vendor', partnerId: String(vendor._id), partnerName: vendor.name,
      });

      await this.postJournalEntry(schoolSlug, {
        date: billDate, reference: bill.billNo,
        narration: `Vendor bill ${bill.billNo} — ${vendor.name}`,
        sourceType: 'vendor_bill', sourceId: String(bill._id),
        lines: journalLines,
      });
    } catch (err: any) {
      // A ledger posting failure must never block the underlying bill —
      // same convention as postFeeInvoiceJournal etc.
    }

    return bill;
  }

  // ── Vendor Payments ────────────────────────────────────────
  async recordVendorPayment(billId: string, schoolSlug: string, data: any) {
    const bill = await this.vendorBillModel.findOne({ _id: billId, schoolSlug });
    if (!bill) throw new NotFoundException('Vendor bill not found');
    if (bill.status === 'paid') throw new BadRequestException('Bill already fully paid');
    if (bill.status === 'cancelled') throw new BadRequestException('Cannot pay a cancelled bill');

    const amount = Math.round(Number(data.amount) * 100) / 100;
    if (!amount || amount <= 0) throw new BadRequestException('amount must be greater than 0');
    if (amount > bill.balanceDue + 0.01) {
      throw new BadRequestException(`Payment amount (${amount}) exceeds balance due (${bill.balanceDue})`);
    }

    // Phase 3 — withholding is deducted at PAYMENT time (not accrued at
    // bill time): if the vendor is tagged with a WithholdingTaxCategory,
    // a portion of this payment's gross `amount` is withheld and posted
    // to Withholding Tax Payable instead of paid out in cash. The vendor
    // is still deemed paid in full for `amount` (paidAmount/balanceDue
    // below use the GROSS amount, unchanged from Phase 2) — only the cash
    // leg of the journal entry shrinks.
    let withholdingAmount = 0;
    let withholdingCategory: any = null;
    const vendor = await this.vendorModel.findOne({ _id: bill.vendorId, schoolSlug });
    if (vendor?.withholdingCategoryId) {
      withholdingCategory = await this.withholdingCategoryModel.findOne({ _id: vendor.withholdingCategoryId, schoolSlug, isActive: true });
      if (withholdingCategory) {
        withholdingAmount = Math.round(amount * (withholdingCategory.rate || 0)) / 100;
        withholdingAmount = Math.min(withholdingAmount, amount); // never withhold more than the payment itself
      }
    }
    const cashAmount = Math.round((amount - withholdingAmount) * 100) / 100;

    const payment = new this.vendorPaymentModel({
      billId: bill._id, billNo: bill.billNo, vendorId: bill.vendorId, vendorName: bill.vendorName,
      amount, paymentDate: new Date(data.paymentDate || Date.now()),
      paymentMethod: data.paymentMethod, referenceNumber: data.referenceNumber,
      withholdingAmount,
      bankAccountId: data.bankAccountId,
      schoolSlug,
    });

    // Phase 6 — see recordPayment's identical note on bankAccountName denorm.
    if (payment.bankAccountId) {
      const bankAcc = await this.bankModel.findOne({ _id: payment.bankAccountId, schoolSlug });
      if (bankAcc) payment.bankAccountName = `${bankAcc.bankName} — ${bankAcc.accountTitle}`;
    }

    // Phase 5 — multi-currency realized FX, mirror image of recordPayment's
    // AR-side logic. If this bill was booked in a foreign currency, resolve
    // the rate AT PAYMENT DATE and post the difference vs the bill's
    // booked rate as a realized gain/loss so the entry still balances.
    // No-op when the bill has no currencyCode (the default).
    //
    // Worked example: bill booked at rate 280 (PKR per USD) for a $1,000
    // liability (no withholding, for simplicity); payment settles the full
    // $1,000 at rate 285.
    //   apBaseAmount   = 1000 * 280 = 280,000  (clears AP at the booked rate)
    //   cashBaseAmount = 1000 * 285 = 285,000  (actual cash paid out)
    //   fxDifference   = 285,000 - 280,000 = +5,000 — the school had to pay
    //     out MORE base currency than the liability was carried at: a
    //     realized LOSS (opposite sign convention from the AR side).
    //   Entry: Dr AP 280,000 / Dr FX Loss 5,000 / Cr Cash 285,000 — balances.
    let apBaseAmount: number | undefined;
    let cashBaseAmount: number | undefined;
    let withholdingBaseAmount: number | undefined;
    let fxDifference = 0;
    const baseCurrency = await this.getBaseCurrencyCode(schoolSlug);
    if (bill.currencyCode && bill.currencyCode !== baseCurrency) {
      const billRate = bill.exchangeRate || 1;
      const paymentRate = await this.getRateOn(schoolSlug, bill.currencyCode, payment.paymentDate);
      const diff = this.computeFxDifference(amount, billRate, paymentRate);
      apBaseAmount = diff.baseAtOriginalRate;
      withholdingBaseAmount = Math.round(withholdingAmount * paymentRate * 100) / 100;
      cashBaseAmount = Math.round((diff.baseAtNewRate - withholdingBaseAmount) * 100) / 100;
      fxDifference = diff.fxDifference;
      payment.currencyCode = bill.currencyCode;
      payment.exchangeRate = paymentRate;
    }
    await payment.save();

    const newPaid = (bill.paidAmount || 0) + amount;
    const newBalance = bill.totalAmount - newPaid;
    const newStatus = newBalance <= 0.01 ? 'paid' : 'partial';

    await this.vendorBillModel.findByIdAndUpdate(billId, {
      $set: { paidAmount: newPaid, balanceDue: Math.max(0, newBalance), status: newStatus },
    });

    try {
      const lines: any[] = [
        { accountCode: '2000', debit: apBaseAmount ?? amount, partnerType: 'vendor', partnerId: String(bill.vendorId), partnerName: bill.vendorName },
        { accountCode: this.mapPaymentMethodToAccount(data.paymentMethod), credit: cashBaseAmount ?? cashAmount, partnerType: 'vendor', partnerId: String(bill.vendorId), partnerName: bill.vendorName, bankAccountId: payment.bankAccountId, bankAccountName: payment.bankAccountName },
      ];
      if (withholdingAmount > 0 && withholdingCategory) {
        lines.push({
          accountCode: withholdingCategory.accountCode, credit: withholdingBaseAmount ?? withholdingAmount,
          partnerType: 'vendor', partnerId: String(bill.vendorId), partnerName: bill.vendorName,
          taxTemplateName: withholdingCategory.name,
        });
      }
      if (fxDifference > 0) {
        lines.push({ accountCode: FX_GAIN_LOSS_ACCOUNT_CODE, debit: fxDifference, partnerType: 'vendor', partnerId: String(bill.vendorId), partnerName: bill.vendorName });
      } else if (fxDifference < 0) {
        lines.push({ accountCode: FX_GAIN_LOSS_ACCOUNT_CODE, credit: -fxDifference, partnerType: 'vendor', partnerId: String(bill.vendorId), partnerName: bill.vendorName });
      }
      await this.postJournalEntry(schoolSlug, {
        date: payment.paymentDate, reference: bill.billNo,
        narration: `Vendor payment for bill ${bill.billNo} — ${bill.vendorName}`,
        sourceType: 'vendor_payment', sourceId: String(payment._id),
        lines,
      });
    } catch (err: any) {
      // see createVendorBill note
    }

    return payment;
  }

  async getVendorPayments(schoolSlug: string, vendorId?: string) {
    const filter: any = { schoolSlug };
    if (vendorId) filter.vendorId = vendorId;
    return this.vendorPaymentModel.find(filter).sort({ paymentDate: -1 }).limit(200);
  }

  // ── Reports — AR/AP aging, credit balance, payment period ─
  private agingBucket(daysOverdue: number): 'current' | '1-30' | '31-60' | '61-90' | '90+' {
    if (daysOverdue <= 0) return 'current';
    if (daysOverdue <= 30) return '1-30';
    if (daysOverdue <= 60) return '31-60';
    if (daysOverdue <= 90) return '61-90';
    return '90+';
  }

  // Buckets outstanding fee invoices by days-overdue from dueDate (falling
  // back to createdAt for older invoices that predate the dueDate field),
  // grouped by student/family — reuses the same guardians[0] lookup
  // pattern as getOutstandingReport's 'family' groupBy.
  async getArAging(schoolSlug: string, asOf?: string) {
    const asOfDate = asOf ? new Date(asOf) : new Date();
    const invoices = await this.invoiceModel.aggregate([
      { $match: { schoolSlug, isDeleted: { $ne: true }, status: { $in: ['sent', 'partial', 'overdue'] }, balanceDue: { $gt: 0 } } },
      { $lookup: { from: 'students', localField: 'studentId', foreignField: '_id', as: 'student' } },
      { $unwind: { path: '$student', preserveNullAndEmptyArrays: true } },
      { $project: {
        studentId: 1, studentName: 1, balanceDue: 1, dueDate: 1, createdAt: 1, grade: 1,
        familyKey: { $ifNull: [{ $arrayElemAt: ['$student.guardians.phone', 0] }, 'Unknown Family'] },
        guardianName: { $ifNull: [{ $arrayElemAt: ['$student.guardians.name', 0] }, 'Unknown'] },
      } },
    ]);

    const buckets: Record<string, number> = { current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
    const byStudent = new Map<string, any>();
    for (const inv of invoices) {
      const refDate = inv.dueDate ? new Date(inv.dueDate) : new Date(inv.createdAt);
      const daysOverdue = Math.floor((asOfDate.getTime() - refDate.getTime()) / 86400000);
      const bucket = this.agingBucket(daysOverdue);
      buckets[bucket] += inv.balanceDue;

      const sid = String(inv.studentId || inv.studentName);
      if (!byStudent.has(sid)) {
        byStudent.set(sid, {
          studentId: sid, studentName: inv.studentName, familyKey: inv.familyKey, guardianName: inv.guardianName,
          current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0, total: 0,
        });
      }
      const entry = byStudent.get(sid);
      entry[bucket] += inv.balanceDue;
      entry.total += inv.balanceDue;
    }

    const rows = Array.from(byStudent.values()).sort((a, b) => b.total - a.total);
    const grandTotal = rows.reduce((a, r) => a + r.total, 0);
    return { asOf: asOfDate, buckets, rows, grandTotal };
  }

  // Same bucketing logic as getArAging, but against VendorBill and
  // grouped by vendor instead of student.
  async getApAging(schoolSlug: string, asOf?: string) {
    const asOfDate = asOf ? new Date(asOf) : new Date();
    const bills = await this.vendorBillModel.find({
      schoolSlug, status: { $in: ['posted', 'partial'] }, balanceDue: { $gt: 0 },
    }).lean();

    const buckets: Record<string, number> = { current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
    const byVendor = new Map<string, any>();
    for (const bill of bills as any[]) {
      const daysOverdue = Math.floor((asOfDate.getTime() - new Date(bill.dueDate).getTime()) / 86400000);
      const bucket = this.agingBucket(daysOverdue);
      buckets[bucket] += bill.balanceDue;

      const vid = String(bill.vendorId);
      if (!byVendor.has(vid)) {
        byVendor.set(vid, {
          vendorId: vid, vendorName: bill.vendorName,
          current: 0, '1-30': 0, '31-60': 0, '61-90': 0, '90+': 0, total: 0,
        });
      }
      const entry = byVendor.get(vid);
      entry[bucket] += bill.balanceDue;
      entry.total += bill.balanceDue;
    }

    const rows = Array.from(byVendor.values()).sort((a, b) => b.total - a.total);
    const grandTotal = rows.reduce((a, r) => a + r.total, 0);
    return { asOf: asOfDate, buckets, rows, grandTotal };
  }

  // Aggregates at the student level (sum of all invoices' totalAmount vs
  // sum of all payments) rather than trusting per-invoice balanceDue to
  // go negative — recordPayment's newBalance is clamped to
  // Math.max(0, ...) before being saved, so a per-invoice negative
  // balanceDue can never actually occur in this data model; a credit can
  // only be observed by comparing totals across a student's invoices.
  async getCustomerCreditBalance(schoolSlug: string) {
    const rows = await this.invoiceModel.aggregate([
      { $match: { schoolSlug, isDeleted: { $ne: true } } },
      { $group: {
        _id: '$studentId',
        studentName: { $first: '$studentName' },
        totalInvoiced: { $sum: '$totalAmount' },
        totalPaid: { $sum: '$paidAmount' },
      } },
      { $project: {
        studentName: 1, totalInvoiced: 1, totalPaid: 1,
        creditAmount: { $subtract: ['$totalPaid', '$totalInvoiced'] },
      } },
      { $match: { creditAmount: { $gt: 0.01 } } },
      { $sort: { creditAmount: -1 } },
    ]);
    return { rows, totalCredit: rows.reduce((a: number, r: any) => a + r.creditAmount, 0) };
  }

  // "How long does it take us to collect" — average days between an
  // invoice's creation and the payment that settled it, plus a simple
  // month-by-month invoiced/collected/avg-days-to-pay breakdown.
  async getPaymentPeriodReport(schoolSlug: string, from?: string, to?: string) {
    const paymentMatch: any = { schoolSlug, isRefunded: { $ne: true } };
    if (from || to) {
      paymentMatch.paymentDate = {};
      if (from) paymentMatch.paymentDate.$gte = new Date(from);
      if (to) paymentMatch.paymentDate.$lte = new Date(to);
    }

    const payments = await this.paymentModel.aggregate([
      { $match: paymentMatch },
      { $lookup: { from: 'invoices', localField: 'invoiceId', foreignField: '_id', as: 'inv' } },
      { $unwind: { path: '$inv', preserveNullAndEmptyArrays: true } },
      { $project: {
        amount: 1, paymentDate: 1,
        invoiceCreatedAt: '$inv.createdAt',
        daysToPay: {
          $cond: [
            { $ifNull: ['$inv.createdAt', false] },
            { $divide: [{ $subtract: ['$paymentDate', '$inv.createdAt'] }, 1000 * 60 * 60 * 24] },
            null,
          ],
        },
        yearMonth: { $dateToString: { format: '%Y-%m', date: '$paymentDate' } },
      } },
    ]);

    const validDays = payments.filter((p: any) => p.daysToPay != null).map((p: any) => p.daysToPay);
    const avgDaysToPay = validDays.length ? validDays.reduce((a: number, b: number) => a + b, 0) / validDays.length : 0;
    const totalCollected = payments.reduce((a: number, p: any) => a + p.amount, 0);

    const monthMap = new Map<string, any>();
    for (const p of payments as any[]) {
      if (!monthMap.has(p.yearMonth)) monthMap.set(p.yearMonth, { month: p.yearMonth, collected: 0, count: 0, daysSum: 0, daysCount: 0 });
      const entry = monthMap.get(p.yearMonth);
      entry.collected += p.amount;
      entry.count += 1;
      if (p.daysToPay != null) { entry.daysSum += p.daysToPay; entry.daysCount += 1; }
    }

    const invoiceMatch: any = { schoolSlug, isDeleted: { $ne: true } };
    if (from || to) {
      invoiceMatch.createdAt = {};
      if (from) invoiceMatch.createdAt.$gte = new Date(from);
      if (to) invoiceMatch.createdAt.$lte = new Date(to);
    }
    const invoicedByMonth = await this.invoiceModel.aggregate([
      { $match: invoiceMatch },
      { $project: { totalAmount: 1, yearMonth: { $dateToString: { format: '%Y-%m', date: '$createdAt' } } } },
      { $group: { _id: '$yearMonth', invoiced: { $sum: '$totalAmount' } } },
    ]);
    const invoicedMap = new Map(invoicedByMonth.map((r: any) => [r._id, r.invoiced]));

    const monthly = Array.from(monthMap.values())
      .map((m: any) => ({
        month: m.month,
        collected: m.collected,
        invoiced: invoicedMap.get(m.month) || 0,
        avgDaysToPay: m.daysCount ? Math.round((m.daysSum / m.daysCount) * 10) / 10 : null,
      }))
      .sort((a, b) => a.month.localeCompare(b.month));

    return {
      avgDaysToPay: Math.round(avgDaysToPay * 10) / 10,
      totalCollected,
      paymentCount: payments.length,
      monthly,
    };
  }

  // ============================================================
  // PHASE 3 — TAX ENGINE (sales/purchase/withholding tax templates,
  // item-level tax defaults, tax rules, withholding categories, and the
  // tax summary report). Fully additive/optional: a school that hasn't
  // configured any TaxTemplate sees zero behavior change in invoices or
  // vendor bills. See the Odoo-standard finance build plan doc.
  // ============================================================

  // ── Tax Templates ────────────────────────────────────────────
  async getTaxTemplates(schoolSlug: string, type?: string) {
    const filter: any = { schoolSlug };
    if (type) filter.type = type;
    return this.taxTemplateModel.find(filter).sort({ name: 1 });
  }

  async createTaxTemplate(data: any) {
    return this.taxTemplateModel.create(data);
  }

  async updateTaxTemplate(id: string, schoolSlug: string, data: any) {
    const tpl = await this.taxTemplateModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
    if (!tpl) throw new NotFoundException('Tax template not found');
    return tpl;
  }

  // ── Item Tax Templates ───────────────────────────────────────
  async getItemTaxTemplates(schoolSlug: string, direction?: string) {
    const filter: any = { schoolSlug };
    if (direction) filter.direction = direction;
    return this.itemTaxTemplateModel.find(filter).populate('taxTemplateId').sort({ itemType: 1 });
  }

  async createItemTaxTemplate(data: any) {
    return this.itemTaxTemplateModel.create(data);
  }

  async updateItemTaxTemplate(id: string, schoolSlug: string, data: any) {
    const item = await this.itemTaxTemplateModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
    if (!item) throw new NotFoundException('Item tax template not found');
    return item;
  }

  // ── Tax Rules ─────────────────────────────────────────────────
  async getTaxRules(schoolSlug: string) {
    return this.taxRuleModel.find({ schoolSlug }).populate('taxTemplateId').sort({ priority: 1 });
  }

  async createTaxRule(data: any) {
    return this.taxRuleModel.create(data);
  }

  async updateTaxRule(id: string, schoolSlug: string, data: any) {
    const rule = await this.taxRuleModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
    if (!rule) throw new NotFoundException('Tax rule not found');
    return rule;
  }

  // ── Withholding Tax Categories ────────────────────────────────
  async getWithholdingCategories(schoolSlug: string) {
    return this.withholdingCategoryModel.find({ schoolSlug }).sort({ name: 1 });
  }

  async createWithholdingCategory(data: any) {
    return this.withholdingCategoryModel.create(data);
  }

  async updateWithholdingCategory(id: string, schoolSlug: string, data: any) {
    const cat = await this.withholdingCategoryModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
    if (!cat) throw new NotFoundException('Withholding tax category not found');
    return cat;
  }

  // ── Tax Summary Report ───────────────────────────────────────
  // Aggregates posted journal lines by tax account code (Sales Tax
  // Payable 2400, Input/Purchase Tax Receivable 1400, Withholding Tax
  // Payable 2500) within the date range, plus a breakdown by
  // taxTemplateName (denormalized onto the journal line at posting time).
  async getTaxSummaryReport(schoolSlug: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);
    const TAX_ACCOUNT_CODES = ['2400', '1400', '2500'];

    const agg = await this.journalModel.aggregate([
      { $match: { schoolSlug, status: 'posted', ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) } },
      { $unwind: '$lines' },
      { $match: { 'lines.accountCode': { $in: TAX_ACCOUNT_CODES } } },
      { $group: {
        _id: { accountCode: '$lines.accountCode', taxTemplateName: '$lines.taxTemplateName' },
        debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' },
      } },
    ]);

    let salesTaxCollected = 0, inputTaxRecoverable = 0, withholdingDeducted = 0;
    const byTemplate = new Map<string, { taxTemplateName: string; accountCode: string; amount: number }>();
    for (const row of agg as any[]) {
      const accountCode = row._id.accountCode;
      const name = row._id.taxTemplateName || 'Unspecified';
      // 1400 (Input Tax Receivable) is an asset — its natural balance
      // increases on debit; 2400/2500 are liabilities — increase on credit.
      const net = accountCode === '1400' ? (row.debit - row.credit) : (row.credit - row.debit);
      if (accountCode === '2400') salesTaxCollected += net;
      if (accountCode === '1400') inputTaxRecoverable += net;
      if (accountCode === '2500') withholdingDeducted += net;

      const key = `${accountCode}::${name}`;
      if (!byTemplate.has(key)) byTemplate.set(key, { taxTemplateName: name, accountCode, amount: 0 });
      byTemplate.get(key)!.amount += net;
    }

    return {
      from: from ? new Date(from) : null,
      to: to ? new Date(to) : null,
      salesTaxCollected: Math.round(salesTaxCollected * 100) / 100,
      inputTaxRecoverable: Math.round(inputTaxRecoverable * 100) / 100,
      withholdingDeducted: Math.round(withholdingDeducted * 100) / 100,
      breakdown: Array.from(byTemplate.values()).sort((a, b) => b.amount - a.amount),
    };
  }

  // ============================================================
  // PHASE 7 — REPORT SUITE (Sales Commission, Payment Summary, Vendor
  // Contacts, Tax Detail, Profitability suite). Every number below is
  // computed from real posted JournalEntry/Payment/Vendor data — see
  // claude/finance-module-odoo-standard-build-plan.md for scope. Trial
  // Balance and General Ledger shipped in Phase 1; Payment Period and
  // Customer Credit Balance shipped in Phase 2 (see getPaymentPeriodReport /
  // getCustomerCreditBalance above) — not duplicated here.
  // ============================================================

  // ── Sales Commission — rule + assignment setup ────────────
  async getSalesCommissionRules(schoolSlug: string) {
    return this.commissionRuleModel.find({ schoolSlug }).sort({ referralSourceName: 1 });
  }
  async createSalesCommissionRule(data: any) {
    const rule = new this.commissionRuleModel(data);
    return rule.save();
  }
  async updateSalesCommissionRule(id: string, schoolSlug: string, data: any) {
    return this.commissionRuleModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
  }
  async deleteSalesCommissionRule(id: string, schoolSlug: string) {
    const rule = await this.commissionRuleModel.findOne({ _id: id, schoolSlug });
    if (!rule) throw new NotFoundException('Commission rule not found');
    rule.isActive = false;
    return rule.save();
  }

  async getCommissionAssignments(schoolSlug: string) {
    return this.commissionAssignmentModel.find({ schoolSlug }).sort({ referralSourceName: 1 });
  }
  async createCommissionAssignment(data: any) {
    const assignment = new this.commissionAssignmentModel(data);
    return assignment.save();
  }
  async deleteCommissionAssignment(id: string, schoolSlug: string) {
    const assignment = await this.commissionAssignmentModel.findOne({ _id: id, schoolSlug });
    if (!assignment) throw new NotFoundException('Commission assignment not found');
    return this.commissionAssignmentModel.deleteOne({ _id: id, schoolSlug });
  }

  // Commission owed by referral source = configured rate applied to real
  // fee collections (Payment records) from students/families actually
  // assigned to that referral source. Starts empty until a school
  // configures at least one rule AND one assignment — no fabricated rows.
  async getSalesCommissionReport(schoolSlug: string, from?: string, to?: string) {
    const [rules, assignments] = await Promise.all([
      this.commissionRuleModel.find({ schoolSlug, isActive: true }).lean(),
      this.commissionAssignmentModel.find({ schoolSlug }).lean(),
    ]);

    if (!rules.length) {
      return { rows: [], totalCommissionOwed: 0, configured: false, assignedCount: assignments.length,
        note: 'No referral-source commission rules configured yet. Set up a rule (rate % or flat amount per referral source) to start tracking commission owed.' };
    }
    if (!assignments.length) {
      return { rows: [], totalCommissionOwed: 0, configured: true, assignedCount: 0,
        note: 'Commission rules exist but no family/student has been assigned to a referral source yet. Commission owed will populate once assignments are made.' };
    }

    const ruleBySource = new Map(rules.map((r: any) => [r.referralSourceName, r]));

    const familyIds = assignments.filter((a: any) => a.targetType === 'family').map((a: any) => a.targetId);
    const families = familyIds.length
      ? await this.familyModel.find({ schoolSlug, _id: { $in: familyIds.filter(Types.ObjectId.isValid) } }).lean()
      : [];
    const familyStudentMap = new Map(families.map((f: any) => [String(f._id), (f.studentIds || []).map(String)]));

    const bySource = new Map<string, Set<string>>();
    for (const a of assignments as any[]) {
      if (!ruleBySource.has(a.referralSourceName)) continue;
      const set = bySource.get(a.referralSourceName) || new Set<string>();
      if (a.targetType === 'student') set.add(a.targetId);
      else if (a.targetType === 'family') for (const sid of familyStudentMap.get(a.targetId) || []) set.add(sid);
      bySource.set(a.referralSourceName, set);
    }

    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);

    const rows: any[] = [];
    let totalCommissionOwed = 0;
    for (const [sourceName, studentIdSet] of bySource) {
      const rule: any = ruleBySource.get(sourceName);
      const studentIds = Array.from(studentIdSet).filter(Types.ObjectId.isValid);
      const collectedAgg = studentIds.length ? await this.paymentModel.aggregate([
        { $match: { schoolSlug, studentId: { $in: studentIds.map(id => new Types.ObjectId(id)) }, isRefunded: { $ne: true }, ...(Object.keys(dateFilter).length ? { paymentDate: dateFilter } : {}) } },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]) : [];
      const totalCollected = collectedAgg[0]?.total || 0;
      const paymentCount = collectedAgg[0]?.count || 0;
      const commissionOwed = rule.rateType === 'flat' ? rule.rateValue * paymentCount : totalCollected * (rule.rateValue / 100);
      totalCommissionOwed += commissionOwed;
      rows.push({
        referralSourceName: sourceName, rateType: rule.rateType, rateValue: rule.rateValue,
        assignedTargetCount: studentIdSet.size, totalCollected, paymentCount,
        commissionOwed: Math.round(commissionOwed * 100) / 100,
      });
    }

    return {
      rows: rows.sort((a, b) => b.commissionOwed - a.commissionOwed),
      totalCommissionOwed: Math.round(totalCommissionOwed * 100) / 100,
      configured: true, assignedCount: assignments.length,
    };
  }

  // ── Sales Payment Summary — collections by period/method/collector ──
  async getPaymentSummaryReport(schoolSlug: string, from?: string, to?: string, groupBy: string = 'month') {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);
    const match: any = { schoolSlug, isRefunded: { $ne: true }, ...(Object.keys(dateFilter).length ? { paymentDate: dateFilter } : {}) };
    const dateFormat = groupBy === 'day' ? '%Y-%m-%d' : groupBy === 'week' ? '%G-W%V' : '%Y-%m';

    const [byPeriod, byMethod, byCollector, totalsAgg] = await Promise.all([
      this.paymentModel.aggregate([
        { $match: match },
        { $group: { _id: { $dateToString: { format: dateFormat, date: '$paymentDate' } }, total: { $sum: '$amount' }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
      this.paymentModel.aggregate([
        { $match: match },
        { $group: { _id: '$paymentMethod', total: { $sum: '$amount' }, count: { $sum: 1 } } },
        { $sort: { total: -1 } },
      ]),
      this.paymentModel.aggregate([
        { $match: match },
        { $group: { _id: '$collectedBy', total: { $sum: '$amount' }, count: { $sum: 1 } } },
        { $sort: { total: -1 } },
      ]),
      this.paymentModel.aggregate([
        { $match: match },
        { $group: { _id: null, total: { $sum: '$amount' }, count: { $sum: 1 }, avg: { $avg: '$amount' } } },
      ]),
    ]);

    return {
      groupBy,
      byPeriod: byPeriod.map((r: any) => ({ period: r._id, total: r.total, count: r.count })),
      byMethod: byMethod.map((r: any) => ({ paymentMethod: r._id || 'Unspecified', total: r.total, count: r.count })),
      byCollector: byCollector.map((r: any) => ({ collectedBy: r._id || 'Unspecified', total: r.total, count: r.count })),
      totals: totalsAgg[0] ? { total: totalsAgg[0].total, count: totalsAgg[0].count, avgPayment: Math.round((totalsAgg[0].avg || 0) * 100) / 100 } : { total: 0, count: 0, avgPayment: 0 },
    };
  }

  // ── Address & Contacts — Vendor contact directory (the one contact
  // list genuinely owned by Finance; Student/Family contacts belong to the
  // Students module, not duplicated here) ────────────────────
  async getVendorContactsReport(schoolSlug: string) {
    return this.vendorModel.find({ schoolSlug, isActive: true })
      .select('name contactPerson phone email address taxId')
      .sort({ name: 1 })
      .lean();
  }

  // ── Tax Detail Report — every posted journal line that hit a tax
  // account, in one place, instead of three separate General Ledger runs ──
  async getTaxDetailReport(schoolSlug: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);
    const TAX_ACCOUNT_CODES = ['2400', '1400', '2500'];

    const entries = await this.journalModel.find({
      schoolSlug, status: 'posted', 'lines.accountCode': { $in: TAX_ACCOUNT_CODES },
      ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}),
    }).sort({ date: 1, createdAt: 1 }).lean();

    const rows: any[] = [];
    for (const e of entries as any[]) {
      const taxLines = e.lines.filter((l: any) => TAX_ACCOUNT_CODES.includes(l.accountCode));
      const otherLines = e.lines.filter((l: any) => !TAX_ACCOUNT_CODES.includes(l.accountCode));
      // Base amount — derived from the entry's own non-tax lines (real
      // posted data, not fabricated). Revenue/expense legs of a tax-bearing
      // posting are conventionally the credit side (fee revenue) or the
      // debit side (purchase expense); prefer whichever is non-zero.
      const otherCredit = otherLines.reduce((s: number, l: any) => s + (l.credit || 0), 0);
      const otherDebit = otherLines.reduce((s: number, l: any) => s + (l.debit || 0), 0);
      const baseAmount = otherCredit > 0 ? otherCredit : otherDebit;
      for (const l of taxLines) {
        rows.push({
          date: e.date, entryNo: e.entryNo, reference: e.reference, narration: e.narration,
          accountCode: l.accountCode, accountName: l.accountName,
          taxTemplateName: l.taxTemplateName || 'Unspecified',
          baseAmount, debit: l.debit, credit: l.credit,
          partnerName: l.partnerName || null,
        });
      }
    }
    const totalDebit = rows.reduce((s, r) => s + r.debit, 0);
    const totalCredit = rows.reduce((s, r) => s + r.credit, 0);
    return { from: from ? new Date(from) : null, to: to ? new Date(to) : null, rows, totalDebit, totalCredit };
  }

  // ── Gross Profit ───────────────────────────────────────────
  // Domain-specific definition (a school is a services business, not a
  // manufacturer, so there is no classic COGS split from operating
  // expenses): Gross Profit = Total Fee Revenue (4000 Tuition, 4100
  // Admission, 4200 Transport) minus Salaries & Wages (5000) — salary is
  // the direct cost of delivering the educational service itself. All
  // other operating expenses (utilities, maintenance, marketing, etc.)
  // are treated as below-the-line overhead, same as a services P&L would.
  async getGrossProfit(schoolSlug: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);
    const REVENUE_CODES = ['4000', '4100', '4200'];
    const SALARY_CODE = '5000';

    const agg = await this.journalModel.aggregate([
      { $match: { schoolSlug, status: 'posted', ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) } },
      { $unwind: '$lines' },
      { $match: { 'lines.accountCode': { $in: [...REVENUE_CODES, SALARY_CODE] } } },
      { $group: { _id: '$lines.accountCode', debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } },
    ]);

    let totalRevenue = 0, directCost = 0;
    const revenueByAccount: any[] = [];
    for (const row of agg as any[]) {
      if (REVENUE_CODES.includes(row._id)) {
        const net = row.credit - row.debit; // revenue increases on credit
        totalRevenue += net;
        revenueByAccount.push({ accountCode: row._id, amount: net });
      } else if (row._id === SALARY_CODE) {
        directCost = row.debit - row.credit; // expense increases on debit
      }
    }
    const grossProfit = totalRevenue - directCost;
    return {
      from: from ? new Date(from) : null, to: to ? new Date(to) : null,
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      directCost: Math.round(directCost * 100) / 100,
      grossProfit: Math.round(grossProfit * 100) / 100,
      grossMarginPct: totalRevenue > 0 ? Math.round((grossProfit / totalRevenue) * 10000) / 100 : 0,
      revenueByAccount,
      definition: 'Total Fee Revenue (Tuition 4000 + Admission 4100 + Transport 4200) minus Salaries & Wages (5000) — the direct cost of delivering the educational service. Other operating expenses are excluded, same as any services-business gross-profit line.',
    };
  }

  // ── Profitability Analysis by Cost Center ──────────────────
  // Net income per campus/department — which one is genuinely profitable
  // vs. subsidized. Reuses the same journal aggregation as
  // getCostCenterReport but classifies each account by its COA type so
  // revenue and expense can be netted per cost center instead of just
  // debit-credit.
  async getProfitabilityByCostCenter(schoolSlug: string, from?: string, to?: string) {
    const dateFilter: any = {};
    if (from) dateFilter.$gte = new Date(from);
    if (to) dateFilter.$lte = new Date(to);

    const [coas, agg] = await Promise.all([
      this.coaModel.find({ schoolSlug }).select('code type').lean(),
      this.journalModel.aggregate([
        { $match: { schoolSlug, status: 'posted', ...(Object.keys(dateFilter).length ? { date: dateFilter } : {}) } },
        { $unwind: '$lines' },
        { $match: { 'lines.costCenterName': { $ne: null } } },
        { $group: { _id: { costCenterName: '$lines.costCenterName', accountCode: '$lines.accountCode' }, debit: { $sum: '$lines.debit' }, credit: { $sum: '$lines.credit' } } },
      ]),
    ]);
    const typeByCode = new Map(coas.map((c: any) => [c.code, c.type]));

    const byCostCenter = new Map<string, { costCenterName: string; revenue: number; expense: number }>();
    for (const row of agg as any[]) {
      const name = row._id.costCenterName;
      const type = typeByCode.get(row._id.accountCode);
      if (!byCostCenter.has(name)) byCostCenter.set(name, { costCenterName: name, revenue: 0, expense: 0 });
      const bucket = byCostCenter.get(name)!;
      if (type === 'revenue') bucket.revenue += (row.credit - row.debit);
      else if (type === 'expense') bucket.expense += (row.debit - row.credit);
    }

    const rows = Array.from(byCostCenter.values()).map(r => ({
      costCenterName: r.costCenterName,
      revenue: Math.round(r.revenue * 100) / 100,
      expense: Math.round(r.expense * 100) / 100,
      netIncome: Math.round((r.revenue - r.expense) * 100) / 100,
    })).sort((a, b) => b.netIncome - a.netIncome);

    return { from: from ? new Date(from) : null, to: to ? new Date(to) : null, rows };
  }

  // ── Trend Reports — trailing 12 months (or since first posting) of
  // Revenue, Expenses, Net Income, sourced from real JournalEntry postings ──
  async getMonthlyTrends(schoolSlug: string, months: number = 12) {
    const since = new Date();
    since.setMonth(since.getMonth() - (months - 1));
    since.setDate(1);
    since.setHours(0, 0, 0, 0);

    const [coas, entries] = await Promise.all([
      this.coaModel.find({ schoolSlug }).select('code type').lean(),
      this.journalModel.find({ schoolSlug, status: 'posted', date: { $gte: since } }).select('date lines').lean(),
    ]);
    const typeByCode = new Map(coas.map((c: any) => [c.code, c.type]));

    const byMonth = new Map<string, { month: string; revenue: number; expense: number }>();
    for (const e of entries as any[]) {
      const d = new Date(e.date);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (!byMonth.has(key)) byMonth.set(key, { month: key, revenue: 0, expense: 0 });
      const bucket = byMonth.get(key)!;
      for (const l of e.lines || []) {
        const type = typeByCode.get(l.accountCode);
        if (type === 'revenue') bucket.revenue += (l.credit - l.debit);
        else if (type === 'expense') bucket.expense += (l.debit - l.credit);
      }
    }

    const rows: any[] = [];
    const cursor = new Date(since);
    for (let i = 0; i < months; i++) {
      const key = `${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}`;
      const b = byMonth.get(key) || { month: key, revenue: 0, expense: 0 };
      rows.push({
        month: b.month,
        revenue: Math.round(b.revenue * 100) / 100,
        expenses: Math.round(b.expense * 100) / 100,
        netIncome: Math.round((b.revenue - b.expense) * 100) / 100,
      });
      cursor.setMonth(cursor.getMonth() + 1);
    }
    return rows;
  }

  // ============================================================
  // PHASE 8 — Terms & Conditions Templates
  // Attachable to invoices/fee structures/vendor bills via the optional
  // termsTemplateId ref (see schemas/finance.schema.ts). Plain CRUD.
  // ============================================================
  async getTermsTemplates(schoolSlug: string, appliesTo?: string) {
    const filter: any = { schoolSlug };
    if (appliesTo) filter.appliesTo = appliesTo;
    return this.termsTemplateModel.find(filter).sort({ name: 1 });
  }

  async createTermsTemplate(data: any) {
    return this.termsTemplateModel.create(data);
  }

  async updateTermsTemplate(id: string, schoolSlug: string, data: any) {
    const t = await this.termsTemplateModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
    if (!t) throw new NotFoundException('Terms template not found');
    return t;
  }

  async deleteTermsTemplate(id: string, schoolSlug: string) {
    const res = await this.termsTemplateModel.deleteOne({ _id: id, schoolSlug });
    if (res.deletedCount === 0) throw new NotFoundException('Terms template not found');
    return { success: true };
  }

  // ============================================================
  // PHASE 8 — Payment Gateway (integration-ready scaffolding only)
  // No gateway (Stripe/JazzCash/Easypaisa/...) is actually wired up — see
  // schemas/payment-gateway.schema.ts for why, and the file-level comment
  // there about credentialsRef NOT being real secret storage.
  // ============================================================
  async getPaymentGatewayConfig(schoolSlug: string) {
    return this.paymentGatewayConfigModel.findOne({ schoolSlug });
  }

  async upsertPaymentGatewayConfig(schoolSlug: string, data: { provider: string; isActive?: boolean; credentialsRef?: string }) {
    return this.paymentGatewayConfigModel.findOneAndUpdate(
      { schoolSlug },
      { $set: { ...data, schoolSlug } },
      { new: true, upsert: true },
    );
  }

  // Honest placeholder — returns a clear "not configured" response rather
  // than fabricating a fake live integration. See build plan Phase 8.
  async createOnlinePaymentIntent(schoolSlug: string, invoiceId: string, amount: number) {
    const config = await this.paymentGatewayConfigModel.findOne({ schoolSlug, isActive: true });
    if (!config) {
      return { configured: false, message: 'No payment gateway is configured for this school yet.' };
    }
    // No gateway SDK is actually integrated yet — this documents the seam
    // for future work (Stripe/JazzCash/Easypaisa/...) without pretending
    // it's live.
    return {
      configured: true,
      provider: config.provider,
      message: `A payment gateway (${config.provider}) is marked active but no live integration has been implemented yet — this endpoint is scaffolding for future work.`,
      invoiceId, amount,
    };
  }

  // Wired up but explicitly not implemented — documents the webhook seam
  // for whichever gateway is chosen in a future phase.
  async handlePaymentGatewayWebhook(schoolSlug: string, payload: any) {
    return { received: true, processed: false, message: 'Payment gateway webhook handling is not implemented yet — awaiting gateway selection.' };
  }

  // ============================================================
  // ── Payment / Receipt Vouchers ──
  // Client-requested "quick entry" feature, modeled on ERPNext's Payment
  // Entry doctype — ONE unified schema/flow with `paymentType`
  // (receive|pay|transfer) rather than two separate voucher types, since
  // the mechanics (party, accounts, tax, cost center, currency) are
  // identical and only direction/defaults differ. Every voucher posts
  // through postJournalEntry — the same engine as everything else — so it
  // is provably balanced and appears in Trial Balance / General Ledger /
  // Partner Ledger for free.
  //
  // Directionality (the crux of the whole feature — verified by hand, see
  // worked examples in the session report): regardless of paymentType, the
  // posting is always Dr paidToAccountCode / Cr paidFromAccountCode. Only
  // the UI's smart DEFAULTS differ by paymentType (Receive defaults
  // Paid From = a Receivable account, Paid To = Cash/Bank; Pay defaults
  // Paid From = Cash/Bank, Paid To a Payable/Expense account) — the
  // backend does not care which literal accounts are chosen, only that the
  // debit/credit sides are consistently Paid To / Paid From.
  //
  // The PARTY (student/family/vendor/employee/shareholder/other) is
  // attached to whichever side represents them, not whichever side is
  // cash: for `receive` that's the Paid From line (defaults to their
  // Receivable balance); for `pay`/`transfer` that's the Paid To line
  // (defaults to their Payable/expense line). This exactly mirrors
  // ERPNext's own Payment Entry convention (Party Account = Paid From on
  // Receive, Paid To on Pay).
  //
  // "Branch" (client field #4) and "Cost Center" (client field #9) are the
  // SAME field here — costCenterId/costCenterName — see voucher.schema.ts.
  // ============================================================

  // Employee/shareholder/other party types have no backing collection in
  // this Finance module (HR imports Finance, not the reverse — adding a
  // reverse import would be circular) — so 'employee' posts to the ledger
  // as partnerType 'staff' (the same value payroll/expense-claims/advances
  // already use, so a voucher lands in the SAME running balance as those),
  // and 'shareholder'/'other' pass through as their own partnerType values
  // (additive to JournalLine.partnerType — see ledger.schema.ts) purely for
  // getPartnerLedger continuity; neither is validated against any
  // collection, since none exists.
  private voucherPartnerType(partyType: string): string | null {
    if (partyType === 'employee') return 'staff';
    if (['student', 'family', 'vendor', 'shareholder', 'other'].includes(partyType)) return partyType;
    return null;
  }

  // Resolves/validates partyId → partyName for the party types that DO have
  // a real backing collection (student/family/vendor); trusts the supplied
  // partyId/partyName as-is for employee/shareholder/other, exactly as
  // specified — the frontend sources the employee list from HR's own
  // service, and there is no Shareholder concept anywhere in this app.
  private async resolveVoucherParty(schoolSlug: string, partyType: string, partyId?: string, partyName?: string) {
    if (partyType === 'student') {
      if (!partyId) throw new BadRequestException('partyId is required for partyType student');
      const student = await this.studentModel.findOne({ _id: partyId, schoolSlug });
      if (!student) throw new NotFoundException('Student not found');
      return { partyId: String(student._id), partyName: `${(student as any).firstName || ''} ${(student as any).lastName || ''}`.trim() };
    }
    if (partyType === 'family') {
      if (!partyId) throw new BadRequestException('partyId is required for partyType family');
      const family = await this.familyModel.findOne({ _id: partyId, schoolSlug });
      if (!family) throw new NotFoundException('Family not found');
      return { partyId: String(family._id), partyName: (family as any).primaryGuardianName || (family as any).familyCode };
    }
    if (partyType === 'vendor') {
      if (!partyId) throw new BadRequestException('partyId is required for partyType vendor');
      const vendor = await this.vendorModel.findOne({ _id: partyId, schoolSlug });
      if (!vendor) throw new NotFoundException('Vendor not found');
      return { partyId: String(vendor._id), partyName: vendor.name };
    }
    // employee / shareholder / other — free-text, no collection to validate against.
    if (!partyName) throw new BadRequestException('partyName is required');
    return { partyId: partyId || '', partyName };
  }

  // Thin wrapper around getPartnerLedger returning just the latest running
  // balance (0 if no history yet) — powers the live "Party Balance" field
  // in the New Voucher form as the user fills it in, before submission.
  async getVoucherPartyBalance(schoolSlug: string, partyType: string, partyId?: string, partyName?: string) {
    const partnerType = this.voucherPartnerType(partyType);
    if (!partnerType) return { balance: 0 };
    const rows = await this.getPartnerLedger(schoolSlug, partnerType, partyId || undefined, partyId ? undefined : partyName);
    const balance = rows.length ? rows[rows.length - 1].runningBalance : 0;
    return { balance };
  }

  async getVouchers(schoolSlug: string, query: any = {}) {
    const { page = 1, limit = 20, paymentType, partyType, from, to } = query;
    const { skip } = paged(page, limit);
    const filter: any = { schoolSlug };
    if (paymentType) filter.paymentType = paymentType;
    if (partyType) filter.partyType = partyType;
    if (from || to) { filter.postingDate = {}; if (from) filter.postingDate.$gte = new Date(from); if (to) filter.postingDate.$lte = new Date(to); }
    const [data, total] = await Promise.all([
      this.voucherModel.find(filter).sort({ postingDate: -1, createdAt: -1 }).skip(skip).limit(limit),
      this.voucherModel.countDocuments(filter),
    ]);
    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  async getVoucherById(schoolSlug: string, id: string) {
    const voucher = await this.voucherModel.findOne({ _id: id, schoolSlug });
    if (!voucher) throw new NotFoundException('Voucher not found');
    return voucher;
  }

  async createVoucher(schoolSlug: string, data: any, postedBy?: string) {
    const paymentType = data.paymentType;
    if (!['receive', 'pay', 'transfer'].includes(paymentType)) {
      throw new BadRequestException('paymentType must be receive, pay or transfer');
    }
    if (!data.paidFromAccountCode || !data.paidToAccountCode) {
      throw new BadRequestException('paidFromAccountCode and paidToAccountCode are required');
    }
    const paidAmount = Math.round(Number(data.paidAmount) * 100) / 100;
    if (!paidAmount || paidAmount <= 0) throw new BadRequestException('paidAmount must be greater than 0');

    const postingDate = data.postingDate ? new Date(data.postingDate) : new Date();

    const [paidFromAccount, paidToAccount] = await Promise.all([
      this.resolveAccount(schoolSlug, data.paidFromAccountCode),
      this.resolveAccount(schoolSlug, data.paidToAccountCode),
    ]);
    if (!paidFromAccount) throw new BadRequestException(`Account ${data.paidFromAccountCode} not found`);
    if (!paidToAccount) throw new BadRequestException(`Account ${data.paidToAccountCode} not found`);

    const { partyId, partyName } = await this.resolveVoucherParty(schoolSlug, data.partyType, data.partyId, data.partyName);
    const partnerType = this.voucherPartnerType(data.partyType);

    // Cost Center = Branch (same dimension, see file-level note).
    let costCenterId: any = null;
    let costCenterName: string | undefined;
    if (data.costCenterId) {
      const cc = await this.costCenterModel.findOne({ _id: data.costCenterId, schoolSlug });
      if (cc) { costCenterId = cc._id; costCenterName = cc.name; }
    }

    // Multi-currency (Phase 5) — reuse getRateOn/getBaseCurrencyCode rather
    // than reinventing FX handling. Base currency in, base currency out.
    const baseCurrency = await this.getBaseCurrencyCode(schoolSlug);
    const currencyCode = data.currencyCode || baseCurrency;
    let exchangeRate = Number(data.exchangeRate) || 0;
    if (!exchangeRate) {
      exchangeRate = currencyCode === baseCurrency ? 1 : await this.getRateOn(schoolSlug, currencyCode, postingDate);
    }
    const receivedAmount = Math.round(paidAmount * exchangeRate * 100) / 100;

    // Tax (Phase 3) — reuse the existing TaxTemplate shape rather than
    // reinventing tax computation. See the sign-convention note above the
    // section header for the worked-out Dr/Cr logic below.
    let taxTemplate: any = null;
    let taxAmount = 0;
    if (data.taxTemplateId) {
      taxTemplate = await this.taxTemplateModel.findOne({ _id: data.taxTemplateId, schoolSlug, isActive: true });
      if (taxTemplate) {
        taxAmount = data.taxAmount != null
          ? Math.round(Number(data.taxAmount) * 100) / 100
          : (taxTemplate.computationMethod === 'fixed'
            ? Math.round((taxTemplate.rate || 0) * 100) / 100
            : Math.round(receivedAmount * (taxTemplate.rate || 0)) / 100);
      }
    }

    // Snapshot the party's running balance BEFORE this posting — a
    // historical fact about the voucher, not a live-recomputed value (see
    // voucher.schema.ts's partyBalanceBefore comment).
    const { balance: partyBalanceBefore } = await this.getVoucherPartyBalance(schoolSlug, data.partyType, partyId || undefined, partyName);

    const isReceive = paymentType === 'receive';
    const partyAccountCode = isReceive ? paidFromAccount.code : paidToAccount.code;
    const otherAccountCode = isReceive ? paidToAccount.code : paidFromAccount.code;

    // Tax adds to the cash/bank leg for sales/purchase templates (the
    // school pays/collects more than the party amount, e.g. a recoverable
    // input tax on top of a payment); a withholding template instead
    // deducts from the cash/bank leg (the counterparty is deemed paid/
    // received in FULL for `receivedAmount` even though less cash actually
    // moved) — same convention as recordVendorPayment's withholding logic.
    let cashLegAmount = receivedAmount;
    if (taxAmount > 0 && taxTemplate) {
      cashLegAmount = taxTemplate.type === 'withholding' ? receivedAmount - taxAmount : receivedAmount + taxAmount;
    }
    const taxAddsToCashLeg = cashLegAmount > receivedAmount;

    const lines: any[] = [];
    if (isReceive) {
      // Dr paidTo (cash/bank) / Cr paidFrom (party's receivable) — party
      // line carries partnerType/partnerId/partnerName so getPartnerLedger
      // picks it up.
      lines.push({ accountCode: partyAccountCode, credit: receivedAmount, partnerType, partnerId: partyId, partnerName: partyName, costCenterName });
      lines.push({ accountCode: otherAccountCode, debit: cashLegAmount, costCenterName });
      if (taxAmount > 0 && taxTemplate) {
        lines.push(taxAddsToCashLeg
          ? { accountCode: taxTemplate.accountCode, credit: taxAmount, taxTemplateName: taxTemplate.name, costCenterName }
          : { accountCode: taxTemplate.accountCode, debit: taxAmount, taxTemplateName: taxTemplate.name, costCenterName });
      }
    } else {
      // pay / transfer — Dr paidTo (party's payable/expense) / Cr paidFrom
      // (cash/bank).
      lines.push({ accountCode: partyAccountCode, debit: receivedAmount, partnerType, partnerId: partyId, partnerName: partyName, costCenterName });
      lines.push({ accountCode: otherAccountCode, credit: cashLegAmount, costCenterName });
      if (taxAmount > 0 && taxTemplate) {
        lines.push(taxAddsToCashLeg
          ? { accountCode: taxTemplate.accountCode, debit: taxAmount, taxTemplateName: taxTemplate.name, costCenterName }
          : { accountCode: taxTemplate.accountCode, credit: taxAmount, taxTemplateName: taxTemplate.name, costCenterName });
      }
    }

    const sourceType = isReceive ? 'receipt_voucher' : 'payment_voucher';

    const voucher = new this.voucherModel({
      paymentType,
      postingDate,
      costCenterId, costCenterName,
      partyType: data.partyType, partyId, partyName,
      paidFromAccountCode: paidFromAccount.code, paidFromAccountName: paidFromAccount.name,
      paidToAccountCode: paidToAccount.code, paidToAccountName: paidToAccount.name,
      currencyCode, exchangeRate,
      paidAmount, receivedAmount,
      partyBalanceBefore,
      taxTemplateId: taxTemplate?._id || null, taxTemplateName: taxTemplate?.name, taxAmount,
      referenceNumber: data.referenceNumber, referenceDate: data.referenceDate ? new Date(data.referenceDate) : undefined,
      remarks: data.remarks,
      status: 'posted',
      postedBy,
      schoolSlug,
    });

    // A voucher must never exist without its journal posting (unlike some
    // other flows in this file that swallow posting errors) — this IS the
    // posting, not a side effect of one, so a failure here must fail the
    // whole request.
    const entry = await this.postJournalEntry(schoolSlug, {
      date: postingDate,
      reference: data.referenceNumber,
      narration: data.remarks || `${paymentType === 'receive' ? 'Receipt' : paymentType === 'pay' ? 'Payment' : 'Transfer'} voucher — ${partyName}`,
      sourceType,
      sourceId: String(voucher._id),
      postedBy,
      lines,
    });

    voucher.journalEntryId = entry._id as any;
    await voucher.save();
    return voucher;
  }

  // Reverses the voucher's journal entry (swap every line's debit/credit)
  // and marks the original entry 'reversed' — the JournalEntry.status enum
  // has supported 'reversed' since Phase 1. Never deletes anything;
  // accounting records are only ever reversed, matching every other
  // cancel-style action in this file.
  async cancelVoucher(schoolSlug: string, id: string, cancelledBy?: string) {
    const voucher = await this.voucherModel.findOne({ _id: id, schoolSlug });
    if (!voucher) throw new NotFoundException('Voucher not found');
    if (voucher.status === 'cancelled') throw new BadRequestException('Voucher is already cancelled');

    const original = voucher.journalEntryId
      ? await this.journalModel.findOne({ _id: voucher.journalEntryId, schoolSlug }).lean()
      : null;

    if (original) {
      const reversedLines = (original.lines || []).map((l: any) => ({
        accountCode: l.accountCode,
        costCenterName: l.costCenterName,
        debit: l.credit || 0,
        credit: l.debit || 0,
        partnerType: l.partnerType, partnerId: l.partnerId, partnerName: l.partnerName,
        taxTemplateName: l.taxTemplateName,
        bankAccountId: l.bankAccountId, bankAccountName: l.bankAccountName,
      }));
      const reversal = await this.postJournalEntry(schoolSlug, {
        date: new Date(),
        reference: voucher.voucherNo,
        narration: `Reversal of voucher ${voucher.voucherNo}`,
        sourceType: original.sourceType,
        sourceId: String(voucher._id),
        postedBy: cancelledBy,
        lines: reversedLines,
      });
      voucher.reversalJournalEntryId = reversal._id as any;
      await this.journalModel.updateOne({ _id: original._id }, { $set: { status: 'reversed' } });
    }

    voucher.status = 'cancelled';
    voucher.cancelledBy = cancelledBy;
    voucher.cancelledAt = new Date();
    await voucher.save();
    return voucher;
  }
}
