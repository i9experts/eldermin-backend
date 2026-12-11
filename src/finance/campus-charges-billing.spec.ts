import { FinanceService } from './finance.service';
import { buildCampusCharges, billingMonthRange, campusChargeTotal } from './campus-charges.util';

// Transport (bus route) and hostel (bed) allocations each carry a monthly
// fee, but nothing ever billed it - Generate Invoices only read Fee
// Structures. These cover the month rules and the end-to-end challan.

describe('billingMonthRange', () => {
  it('spans the whole month', () => {
    const r = billingMonthRange('2026-02')!;
    expect(r.start.getDate()).toBe(1);
    expect(r.end.getMonth()).toBe(1);
    expect(r.end.getDate()).toBe(28);
  });
  it('rejects a malformed month', () => {
    expect(billingMonthRange('2026-13')).toBeNull();
    expect(billingMonthRange('')).toBeNull();
  });
});

describe('buildCampusCharges', () => {
  const t = (over: any = {}) => ({ studentId: 's1', routeName: 'Route A - DHA', serviceType: 'both', monthlyFee: 3000, isActive: true, startDate: new Date(2026, 7, 1), ...over });
  const h = (over: any = {}) => ({ studentId: 's1', blockName: 'Boys Block', roomNumber: '12', monthlyFee: 8000, status: 'active', checkInDate: new Date(2026, 7, 1), ...over });

  it('bills an active route and bed for the month', () => {
    const lines = buildCampusCharges('2026-09', [t()], [h()]).get('s1')!;
    expect(lines).toEqual([
      expect.objectContaining({ feeHead: 'transport', description: 'Transport Fee - Route A - DHA', amount: 3000, netAmount: 3000, discount: 0, feeStructureId: null }),
      expect.objectContaining({ feeHead: 'hostel', description: 'Hostel Fee - Boys Block, Room 12', amount: 8000, netAmount: 8000 }),
    ]);
  });

  it('labels a one-way service', () => {
    const [line] = buildCampusCharges('2026-09', [t({ serviceType: 'pickup_only' })], []).get('s1')!;
    expect(line.description).toBe('Transport Fee - Route A - DHA (pick-up only)');
  });

  it('skips allocations that start after the month or ended before it', () => {
    const charges = buildCampusCharges('2026-09', [
      t({ startDate: new Date(2026, 9, 1) }),
      t({ studentId: 's2', isActive: false, endDate: new Date(2026, 7, 31) }),
    ], [
      h({ status: 'checked_out', checkOutDate: new Date(2026, 7, 20) }),
    ]);
    expect(charges.size).toBe(0);
  });

  it('still bills the month a student left part-way through', () => {
    const charges = buildCampusCharges('2026-09', [t({ isActive: false, endDate: new Date(2026, 8, 10) })], [h({ status: 'checked_out', checkOutDate: new Date(2026, 8, 15) })]);
    expect(charges.get('s1')!.map((l) => l.feeHead)).toEqual(['transport', 'hostel']);
  });

  it('ignores a removed allocation with no end date', () => {
    expect(buildCampusCharges('2026-09', [t({ isActive: false })], []).size).toBe(0);
  });

  it('bills once, at the newer rate, when a student switched routes mid-month', () => {
    const lines = buildCampusCharges('2026-09', [
      t({ routeName: 'Route A', monthlyFee: 3000, isActive: false, startDate: new Date(2026, 7, 1), endDate: new Date(2026, 8, 12) }),
      t({ routeName: 'Route B', monthlyFee: 3500, startDate: new Date(2026, 8, 12) }),
    ], []).get('s1')!;
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual(expect.objectContaining({ description: 'Transport Fee - Route B', amount: 3500 }));
  });

  it('adds no line for a waived (zero) fee', () => {
    expect(buildCampusCharges('2026-09', [t({ monthlyFee: 0 })], [h({ monthlyFee: 0 })]).size).toBe(0);
  });

  it('campusChargeTotal only counts transport and hostel lines', () => {
    expect(campusChargeTotal([{ feeHead: 'Tuition Fee', netAmount: 5000 }, { feeHead: 'transport', netAmount: 3000 }, { feeHead: 'hostel', amount: 8000 }])).toBe(11000);
    expect(campusChargeTotal(undefined)).toBe(0);
  });
});

// ── generateInvoices end-to-end with stubbed models ──────────────────────────
const FEE_STRUCT_IDX = 1, INVOICE_IDX = 2, DISCOUNT_PROGRAM_IDX = 7, FEE_ASSIGNMENT_IDX = 8,
  STUDENT_FEE_ASSIGNMENT_IDX = 9, STUDENT_IDX = 28, CAMPUS_IDX = 30, STUDENT_TRANSPORT_IDX = 39, HOSTEL_ALLOCATION_IDX = 40;

const lean = (v: any) => ({ lean: () => Promise.resolve(v), select: () => ({ lean: () => Promise.resolve(v) }) });

function setup(opts: { existingInvoices?: any[]; transport?: any[]; hostel?: any[] } = {}) {
  const saved: any[] = [];
  const transportFind = jest.fn(() => lean(opts.transport ?? []));
  const hostelFind = jest.fn(() => lean(opts.hostel ?? []));
  const existingDocs = new Map((opts.existingInvoices ?? []).map((i) => [String(i._id), { ...i, save: jest.fn(async function (this: any) { saved.push(this); return this; }) }]));

  function InvoiceModel(this: any, doc: any) { Object.assign(this, doc, { _id: 'new-inv' }); }
  InvoiceModel.prototype.save = async function () { saved.push(this); return this; };
  (InvoiceModel as any).find = jest.fn((filter: any) => lean(filter.month?.$ne ? [] : (opts.existingInvoices ?? [])));
  (InvoiceModel as any).findOne = jest.fn((f: any) => Promise.resolve(existingDocs.get(String(f._id)) ?? null));
  (InvoiceModel as any).updateMany = jest.fn(async () => ({}));

  const params: any[] = new Array(41).fill({});
  params[FEE_STRUCT_IDX] = { find: () => lean([{ _id: 'fs1', name: 'Grade 3 Tuition', grade: 'Grade 3', isActive: true, items: [{ feeHead: 'Tuition Fee', amount: 5000 }] }]) };
  params[INVOICE_IDX] = InvoiceModel;
  params[DISCOUNT_PROGRAM_IDX] = { find: () => lean([]) };
  params[FEE_ASSIGNMENT_IDX] = { find: () => lean([]) };
  params[STUDENT_FEE_ASSIGNMENT_IDX] = { find: () => lean([]) };
  params[STUDENT_IDX] = { find: (f: any) => lean(f.status === 'active' ? [{ _id: '64b000000000000000000001', firstName: 'Ayesha', lastName: 'Siddiqua', status: 'active', currentGrade: 'Grade 3', currentSection: 'A' }] : []) };
  params[CAMPUS_IDX] = { find: () => lean([]) };
  params[STUDENT_TRANSPORT_IDX] = { find: transportFind };
  params[HOSTEL_ALLOCATION_IDX] = { find: hostelFind };
  const svc: any = new (FinanceService as any)(...params);
  svc.computeSalesTax = jest.fn(async () => ({ taxAmount: 0, taxTemplate: null }));
  svc.postFeeInvoiceJournal = jest.fn(async () => undefined);
  svc.reverseLedgerForSource = jest.fn(async () => undefined);
  return { svc, saved, transportFind, hostelFind };
}

const STUDENT_ID = '64b000000000000000000001';

describe('FinanceService.generateInvoices - transport & hostel', () => {
  it('adds the route and bed fees to the monthly challan', async () => {
    const { svc, saved, transportFind } = setup({
      transport: [{ studentId: STUDENT_ID, routeName: 'Route A', monthlyFee: 3000, isActive: true, startDate: new Date(2026, 7, 1) }],
      hostel: [{ studentId: STUDENT_ID, blockName: 'Boys Block', roomNumber: '12', monthlyFee: 8000, status: 'active', checkInDate: new Date(2026, 7, 1) }],
    });
    const res = await svc.generateInvoices('s', { month: '2026-09', academicYear: '2026-2027' });
    expect(res.created).toBe(1);
    const inv = saved[0];
    expect(inv.items.map((i: any) => [i.feeHead, i.amount])).toEqual([['Tuition Fee', 5000], ['transport', 3000], ['hostel', 8000]]);
    expect(inv.subtotal).toBe(16000);
    expect(inv.totalAmount).toBe(16000);
    expect(inv.balanceDue).toBe(16000);
    // tenant-scoped lookup
    expect((transportFind.mock.calls[0] as any[])[0]).toEqual(expect.objectContaining({ schoolSlug: 's' }));
  });

  it('bills exactly as before for a student with no allocation', async () => {
    const { svc, saved } = setup();
    await svc.generateInvoices('s', { month: '2026-09', academicYear: '2026-2027' });
    expect(saved[0].items.map((i: any) => i.feeHead)).toEqual(['Tuition Fee']);
    expect(saved[0].totalAmount).toBe(5000);
  });

  it('updates an unpaid challan when a bus seat is allocated after it was generated', async () => {
    const { svc, saved } = setup({
      existingInvoices: [{ _id: 'inv-1', studentId: STUDENT_ID, status: 'sent', paidAmount: 0, totalDiscount: 0, items: [{ feeHead: 'Tuition Fee', amount: 5000, netAmount: 5000 }] }],
      transport: [{ studentId: STUDENT_ID, routeName: 'Route A', monthlyFee: 3000, isActive: true, startDate: new Date(2026, 8, 5) }],
    });
    const res = await svc.generateInvoices('s', { month: '2026-09', academicYear: '2026-2027' });
    expect(res.discountsSynced).toBe(1);
    expect(saved[0]._id).toBe('inv-1');
    expect(saved[0].items.map((i: any) => i.feeHead)).toEqual(['Tuition Fee', 'transport']);
    expect(saved[0].totalAmount).toBe(8000);
    expect(saved[0].balanceDue).toBe(8000);
  });

  it('leaves an unpaid challan alone when its transport fee is unchanged', async () => {
    const { svc, saved } = setup({
      existingInvoices: [{ _id: 'inv-1', studentId: STUDENT_ID, status: 'sent', paidAmount: 0, totalDiscount: 0, items: [{ feeHead: 'Tuition Fee', netAmount: 5000 }, { feeHead: 'transport', netAmount: 3000 }] }],
      transport: [{ studentId: STUDENT_ID, routeName: 'Route A', monthlyFee: 3000, isActive: true, startDate: new Date(2026, 7, 1) }],
    });
    const res = await svc.generateInvoices('s', { month: '2026-09', academicYear: '2026-2027' });
    expect(res.skippedAlreadyBilled).toBe(1);
    expect(saved).toHaveLength(0);
  });

  it('never touches a challan that already has a payment', async () => {
    const { svc, saved } = setup({
      existingInvoices: [{ _id: 'inv-1', studentId: STUDENT_ID, status: 'partial', paidAmount: 1000, totalDiscount: 0, items: [{ feeHead: 'Tuition Fee', netAmount: 5000 }] }],
      transport: [{ studentId: STUDENT_ID, routeName: 'Route A', monthlyFee: 3000, isActive: true, startDate: new Date(2026, 7, 1) }],
    });
    await svc.generateInvoices('s', { month: '2026-09', academicYear: '2026-2027' });
    expect(saved).toHaveLength(0);
  });
});

describe('FinanceService.postFeeInvoiceJournal - transport revenue', () => {
  const post = async (invoice: any) => {
    const svc: any = new (FinanceService as any)(...new Array(41).fill({}));
    svc.postJournalEntry = jest.fn(async () => undefined);
    await svc.postFeeInvoiceJournal('s', { _id: 'i1', invoiceNumber: 'INV-1', studentId: 'st1', studentName: 'A', type: 'fee', ...invoice });
    return svc.postJournalEntry.mock.calls[0][1].lines.map((l: any) => [l.accountCode, l.debit ?? 0, l.credit ?? 0]);
  };

  it('credits transport lines to Transport Fee Revenue (4200)', async () => {
    expect(await post({ totalAmount: 16000, items: [{ feeHead: 'Tuition Fee', netAmount: 5000 }, { feeHead: 'transport', netAmount: 3000 }, { feeHead: 'hostel', netAmount: 8000 }] }))
      .toEqual([['1200', 16000, 0], ['4000', 0, 13000], ['4200', 0, 3000]]);
  });

  it('posts exactly as before when there is no transport line', async () => {
    expect(await post({ totalAmount: 5000, items: [{ feeHead: 'Tuition Fee', netAmount: 5000 }] }))
      .toEqual([['1200', 5000, 0], ['4000', 0, 5000]]);
  });
});
