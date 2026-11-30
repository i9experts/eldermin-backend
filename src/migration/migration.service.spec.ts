import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { MigrationService } from './migration.service';

// ── tiny in-memory model: enough of Mongoose for these flows ────────────────
const get = (doc: any, path: string) => path.split('.').reduce((v, k) => (Array.isArray(v) ? v.map((x) => x?.[k]) : v?.[k]), doc);
const eq = (a: any, b: any) => (Array.isArray(a) ? a.some((x) => eq(x, b)) : String(a ?? null) === String(b ?? null));
function matches(doc: any, filter: any): boolean {
  return Object.entries(filter || {}).every(([k, cond]) => {
    if (k === '$or') return (cond as any[]).some((f) => matches(doc, f));
    const v = get(doc, k);
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
      const c: any = cond;
      if ('$in' in c) return c.$in.some((x: any) => eq(v, x));
      if ('$ne' in c) return !eq(v, c.$ne);
      if ('$exists' in c) return (v !== undefined) === c.$exists;
    }
    if (cond === null) return v === null || v === undefined;
    return eq(v, cond);
  });
}
function fakeModel(initial: any[] = []) {
  const docs: any[] = initial.map((d) => ({ _id: new Types.ObjectId(), ...d }));
  const q = (v: any) => ({ lean: () => Promise.resolve(v), then: (r: any, j: any) => Promise.resolve(v).then(r, j) });
  return {
    docs,
    find: jest.fn((f: any) => q(docs.filter((d) => matches(d, f)))),
    findOne: jest.fn((f: any) => q(docs.find((d) => matches(d, f)) ?? null)),
    findById: jest.fn((id: any) => q(docs.find((d) => eq(d._id, id)) ?? null)),
    countDocuments: jest.fn(async (f: any) => docs.filter((d) => matches(d, f)).length),
    create: jest.fn(async (d: any) => { const doc = { _id: new Types.ObjectId(), seq: 0, created: 0, skipped: 0, failed: 0, status: 'committed', ...d }; docs.push(doc); return doc; }),
    insertMany: jest.fn(async (arr: any[]) => { const out = arr.map((d) => ({ _id: new Types.ObjectId(), ...d })); docs.push(...out); return out; }),
    updateOne: jest.fn(async (f: any, u: any) => {
      const d = docs.find((x) => matches(x, f)); if (!d) return { modifiedCount: 0 };
      for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + (v as number);
      for (const [k, v] of Object.entries(u.$set || {})) { if (k === 'guardians.$[].isPrimary') (d.guardians || []).forEach((g: any) => (g.isPrimary = v)); else d[k] = v; }
      for (const [k, v] of Object.entries(u.$push || {})) { d[k] = d[k] || []; const each = (v as any)?.$each; d[k].push(...(each ?? [v])); }
      return { modifiedCount: 1 };
    }),
    updateMany: jest.fn(async (f: any, u: any) => {
      const hit = docs.filter((x) => matches(x, f));
      for (const d of hit) for (const [k, v] of Object.entries(u.$pull || {})) d[k] = (d[k] || []).filter((x: any) => !matches(x, v));
      return { modifiedCount: hit.length };
    }),
    findOneAndUpdate: jest.fn((f: any, u: any) => {
      const d = docs.find((x) => matches(x, f)); const before = d ? { ...d } : null;
      if (d) for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + (v as number);
      return q(before);
    }),
    deleteMany: jest.fn(async (f: any) => { const keep = docs.filter((d) => !matches(d, f)); const n = docs.length - keep.length; docs.splice(0, docs.length, ...keep); return { deletedCount: n }; }),
  };
}

const CTX = { schoolSlug: 's', academicYear: '2026-27', userName: 'Admin', tenantId: '64b0000000000000000000aa' };

function setup(seed: { students?: any[]; invoices?: any[]; payments?: any[]; staff?: any[]; assessments?: any[]; marks?: any[] } = {}) {
  const m = {
    batch: fakeModel(),
    student: fakeModel(seed.students ?? [
      { firstName: 'Ayesha', lastName: 'Khan', grNo: 'GR-1', studentId: 'STU-1', currentGrade: 'Grade 3', currentSection: 'A', status: 'active', schoolSlug: 's', guardians: [] },
      { firstName: 'Bilal', lastName: 'Ahmed', grNo: 'GR-2', studentId: 'STU-2', currentGrade: 'Grade 3', status: 'graduated', schoolSlug: 's', guardians: [{ name: 'Ahmed Raza', relation: 'father', phone: '+923001234567', isPrimary: true }] },
    ]),
    invoice: fakeModel(seed.invoices ?? []),
    payment: fakeModel(seed.payments ?? []),
    year: fakeModel([{ name: '2026-27', startDate: new Date('2026-08-01'), endDate: new Date('2027-07-31'), schoolSlug: 's' }, { name: '2025-26', startDate: new Date('2025-08-01'), endDate: new Date('2026-07-31'), schoolSlug: 's' }]),
    campus: fakeModel([{ name: 'Main Campus', schoolSlug: 's' }]),
    staff: fakeModel(seed.staff ?? []),
    assessment: fakeModel(seed.assessments ?? []),
    mark: fakeModel(seed.marks ?? []),
  };
  const finance = { postJournalEntry: jest.fn(async () => ({})), reverseLedgerForSource: jest.fn(async () => 1) };
  const hr = { createStaff: jest.fn(async (_t: string, data: any) => m.staff.create({ ...data, tenantId: CTX.tenantId })) };
  const svc = new MigrationService(m.batch as any, m.student as any, m.invoice as any, m.payment as any, m.year as any, m.campus as any, m.staff as any, m.assessment as any, m.mark as any, finance as any, hr as any);
  return { svc, m, finance, hr };
}

describe('MigrationService - opening dues', () => {
  it('previews each row: match, amount, duplicates, inactive students', async () => {
    const { svc } = setup();
    const res = await svc.preview('opening_dues', CTX, [
      { student: 'gr 1', amount: 'Rs 12,500' },
      { student: 'GR-2', amount: '3000' },
      { student: 'GR-9', amount: '100' },
      { student: 'GR-1', amount: '50' },
      { student: 'STU-2', amount: 'abc' },
    ], { asOfDate: '31/10/2026' });
    expect(res.rows.map((r) => r.status)).toEqual(['ok', 'warning', 'error', 'error', 'error']);
    expect(res.rows[1].messages.join()).toMatch(/graduated/);
    expect(res.rows[3].messages.join()).toMatch(/more than once/);
    expect(res.summary).toEqual({ total: 5, ok: 1, warning: 1, skip: 0, error: 3 });
  });

  it('creates a brought-forward invoice per student, posts AR against equity, and refuses a second import', async () => {
    const { svc, m, finance } = setup();
    const out = await svc.commit('opening_dues', CTX, [{ student: 'GR-1', amount: '12,500' }, { student: 'GR-2', amount: '3000' }], { asOfDate: '31/10/2026' }, undefined, 'dues.xlsx');
    expect(out.created).toBe(2);
    const inv = m.invoice.docs[0];
    expect(inv).toMatchObject({ month: '2026-10', academicYear: '2026-27', totalAmount: 12500, balanceDue: 12500, status: 'sent', migrationKind: 'opening_dues', importBatchId: out.batchId });
    expect(inv.invoiceNumber).toMatch(/^OB-[0-9A-F]{6}-0001$/);
    expect(m.invoice.docs[1].invoiceNumber).toMatch(/-0002$/);
    expect(inv.items[0]).toMatchObject({ feeHead: 'opening_balance', description: 'Opening balance brought forward (as of 31 Oct 2026)' });
    expect((finance.postJournalEntry.mock.calls[0] as any[])[1]).toMatchObject({ sourceType: 'migration', lines: [{ accountCode: '1200', debit: 15500 }, { accountCode: '3000', credit: 15500 }] });
    expect(m.batch.docs[0]).toMatchObject({ created: 2, totalAmount: 15500, fileName: 'dues.xlsx' });

    const again = await svc.preview('opening_dues', CTX, [{ student: 'GR-1', amount: '100' }], { asOfDate: '31/10/2026' });
    expect(again.rows[0]).toMatchObject({ status: 'skip' });
  });

  it('files a mid-month balance under the previous month', () => {
    const { svc } = setup();
    expect(svc.openingMonth(new Date(Date.UTC(2026, 10, 15)))).toBe('2026-10');
    expect(svc.openingMonth(new Date(Date.UTC(2026, 9, 31)))).toBe('2026-10');
  });

  it('rejects a future as-of date', async () => {
    const { svc } = setup();
    await expect(svc.preview('opening_dues', CTX, [{ student: 'GR-1', amount: '1' }], { asOfDate: '01/01/2099' })).rejects.toThrow(BadRequestException);
  });

  it('adds later chunks to the same batch with continuing numbers', async () => {
    const { svc, m } = setup();
    const first = await svc.commit('opening_dues', CTX, [{ student: 'GR-1', amount: '1' }], { asOfDate: '31/10/2026' });
    await svc.commit('opening_dues', CTX, [{ student: 'GR-2', amount: '2' }], {}, first.batchId);
    expect(m.batch.docs).toHaveLength(1);
    expect(m.batch.docs[0].created).toBe(2);
    expect(m.invoice.docs.map((i) => i.invoiceNumber.slice(-4))).toEqual(['0001', '0002']);
    expect(m.invoice.docs[1].month).toBe('2026-10'); // options come from the batch
  });
});

describe('MigrationService - past fee collections', () => {
  it('creates past challans with their payments, without touching the ledger', async () => {
    const { svc, m, finance } = setup();
    const out = await svc.commit('fee_history', CTX, [
      { student: 'GR-1', month: 'Aug 2026', billed: '5,000', paid: '5000', paymentDate: '08/08/2026', method: 'JazzCash', receiptNo: 'R-77' },
      { student: 'GR-1', month: '2026-09', billed: '5000', paid: '2000' },
      { student: 'GR-2', month: 'Mar 2026', billed: '4000', paid: '' },
    ]);
    expect(out.created).toBe(3);
    const [aug, sep, mar] = m.invoice.docs;
    expect(aug).toMatchObject({ month: '2026-08', academicYear: '2026-27', status: 'paid', paidAmount: 5000, balanceDue: 0, migrationKind: 'fee_history' });
    expect(sep).toMatchObject({ status: 'partial', balanceDue: 3000 });
    expect(mar).toMatchObject({ month: '2026-03', academicYear: '2025-26', status: 'sent', balanceDue: 4000 });
    expect(m.payment.docs).toHaveLength(2);
    expect(m.payment.docs[0]).toMatchObject({ amount: 5000, paymentMethod: 'mobile_wallet', transactionId: 'R-77', invoiceId: aug._id });
    expect(m.payment.docs[1].paymentDate.toISOString().slice(0, 10)).toBe('2026-09-10');
    expect(finance.postJournalEntry).not.toHaveBeenCalled();
    expect(m.batch.docs[0].totalAmount).toBe(7000);
  });

  it('flags bad rows and skips months that already have a challan', async () => {
    const studentId = new Types.ObjectId();
    const { svc } = setup({
      students: [{ _id: studentId, firstName: 'Ayesha', lastName: 'Khan', grNo: 'GR-1', status: 'active', schoolSlug: 's' }],
      invoices: [{ schoolSlug: 's', studentId, month: '2026-08', isDeleted: false }],
    });
    const res = await svc.preview('fee_history', CTX, [
      { student: 'GR-1', month: 'Aug 2026', billed: '5000', paid: '5000' },
      { student: 'GR-1', month: 'Sep 2026', billed: '5000', paid: '6000' },
      { student: 'GR-1', month: 'Smarch', billed: '5000' },
      { student: 'GR-1', month: '2099-01', billed: '5000' },
      { student: 'GR-1', month: 'Oct 2026', billed: '5000', paid: '5000', method: 'barter' },
    ]);
    expect(res.rows.map((r) => r.status)).toEqual(['skip', 'error', 'error', 'error', 'warning']);
    expect(res.rows[4].messages.join(' ')).toMatch(/cash will be used.*10 Oct 2026|10 Oct 2026.*cash will be used/);
  });
});

describe('MigrationService - staff', () => {
  it('creates staff one by one, splits a full name, and skips existing emails', async () => {
    const { svc, hr, m } = setup({ staff: [{ tenantId: CTX.tenantId, email: 'old@school.pk', employeeId: 'EMP-001' }] });
    const out = await svc.commit('staff', CTX, [
      { fullName: 'Muhammad Ali Raza', email: 'ali@school.pk', gender: 'M', campus: 'main campus', salary: '45,000', employmentType: 'Permanent', dateOfJoining: '01/08/2020', cnic: '42101-1234567-1' },
      { firstName: 'Sana', lastName: 'Iqbal', email: 'old@school.pk' },
      { firstName: '', lastName: 'X' },
    ]);
    expect(out).toMatchObject({ created: 1, skipped: 1, failed: 1 });
    const data = (hr.createStaff.mock.calls[0] as any[])[1];
    expect(data).toMatchObject({ firstName: 'Muhammad Ali', lastName: 'Raza', gender: 'male', campus: 'Main Campus', salary: 45000, employmentType: 'full_time', identityDocs: { nationalId: { no: '42101-1234567-1' } }, importBatchId: out.batchId });
    expect(data.campusId).toEqual(m.campus.docs[0]._id);
  });

  it('reports a create failure on its row', async () => {
    const { svc, hr } = setup();
    hr.createStaff.mockRejectedValueOnce({ response: { message: 'Duplicate employee' } });
    const out = await svc.commit('staff', CTX, [{ firstName: 'A', lastName: 'B' }]);
    expect(out.failed).toBe(1);
    expect(out.rows[0].messages).toContain('Duplicate employee');
  });

  it('needs an organisation on the login', async () => {
    const { svc } = setup();
    await expect(svc.preview('staff', { ...CTX, tenantId: undefined }, [{ firstName: 'A' }])).rejects.toThrow(BadRequestException);
  });
});

describe('MigrationService - guardians', () => {
  it('adds guardians, maps relations, skips ones already on file, and can be undone', async () => {
    const { svc, m } = setup();
    const out = await svc.commit('guardians', CTX, [
      { student: 'GR-1', guardianName: 'Imran Khan', relation: 'Abbu', phone: '0300-7654321' },
      { student: 'GR-1', guardianName: 'Nadia Khan', relation: 'Ammi', phone: '0321 1112223', isPrimary: 'yes' },
      { student: 'GR-2', guardianName: 'Ahmed Raza', relation: 'father', phone: '03001234567' },
    ]);
    expect(out).toMatchObject({ created: 2, skipped: 1 });
    const g = m.student.docs[0].guardians;
    expect(g.map((x: any) => [x.name, x.relation, x.isPrimary])).toEqual([['Imran Khan', 'father', false], ['Nadia Khan', 'mother', true]]);
    expect(g[0].phone).toMatch(/3007654321$/);

    await svc.undo(out.batchId, CTX);
    expect(m.student.docs[0].guardians).toEqual([]);
    expect(m.student.docs[1].guardians).toHaveLength(1);
  });
});

describe('MigrationService - marks', () => {
  const exam = () => ({ _id: new Types.ObjectId(), schoolSlug: 's', title: 'Mid Term', grade: 'Grade 3', academicYear: '2026-27', status: 'completed', subjects: [{ subject: 'English', totalMarks: 50, passingMarks: 20 }, { subject: 'Maths', totalMarks: 100, passingMarks: 40 }] });

  it('imports per-subject marks with grades, absents, and range checks', async () => {
    const a = exam();
    const { svc, m } = setup({ assessments: [a] });
    const opts = { assessmentId: String(a._id) };
    const prev = await svc.preview('marks', CTX, [
      { student: 'GR-1', marks: { English: '45', Maths: 'Abs' } },
      { student: 'GR-2', marks: { English: '70' } },
    ], opts);
    expect(prev.rows.map((r) => r.status)).toEqual(['ok', 'error']);
    expect(prev.rows[1].messages.join()).toMatch(/more than the total of 50/);

    const out = await svc.commit('marks', CTX, [{ student: 'GR-1', marks: { English: '45', Maths: 'Abs' } }], opts);
    expect(out.created).toBe(2);
    const [eng, maths] = m.mark.docs;
    expect(eng).toMatchObject({ subject: 'English', obtainedMarks: 45, percentage: 90, result: 'pass', academicYear: '2026-27', importBatchId: out.batchId });
    expect(maths).toMatchObject({ subject: 'Maths', isAbsent: true, result: 'absent' });

    const again = await svc.preview('marks', CTX, [{ student: 'GR-1', marks: { English: '40' } }], opts);
    expect(again.rows[0]).toMatchObject({ status: 'skip' });
    expect(again.rows[0].messages.join()).toMatch(/already has a mark/);

    await svc.undo(out.batchId, CTX);
    expect(m.mark.docs).toHaveLength(0);
  });

  it('needs an exam from this school', async () => {
    const { svc } = setup();
    await expect(svc.preview('marks', CTX, [{ student: 'GR-1', marks: {} }], {})).rejects.toThrow(BadRequestException);
  });
});

describe('MigrationService - undo fee imports', () => {
  it('removes the invoices and payments and reverses the ledger entry', async () => {
    const { svc, m, finance } = setup();
    const out = await svc.commit('opening_dues', CTX, [{ student: 'GR-1', amount: '100' }], { asOfDate: '31/10/2026' });
    const res = await svc.undo(out.batchId, CTX);
    expect(res.removed).toBe(1);
    expect(m.invoice.docs).toHaveLength(0);
    expect(finance.reverseLedgerForSource).toHaveBeenCalledWith('s', 'migration', out.batchId, expect.any(String), 'Admin');
    expect(m.batch.docs[0].status).toBe('undone');
    await expect(svc.undo(out.batchId, CTX)).rejects.toThrow(/already undone/);
  });

  it('refuses when money was collected in Eldermin against imported dues', async () => {
    const { svc, m } = setup();
    const out = await svc.commit('opening_dues', CTX, [{ student: 'GR-1', amount: '100' }], { asOfDate: '31/10/2026' });
    m.payment.docs.push({ _id: new Types.ObjectId(), schoolSlug: 's', invoiceId: m.invoice.docs[0]._id, amount: 50 });
    await expect(svc.undo(out.batchId, CTX)).rejects.toThrow(/Reverse those payments first/);
    expect(m.invoice.docs).toHaveLength(1);
  });

  it('refuses when a balance was already carried onto a newer challan', async () => {
    const { svc, m } = setup();
    const out = await svc.commit('opening_dues', CTX, [{ student: 'GR-1', amount: '100' }], { asOfDate: '31/10/2026' });
    m.invoice.docs[0].rolledForwardInto = new Types.ObjectId();
    await expect(svc.undo(out.batchId, CTX)).rejects.toThrow(/carried onto a newer challan/);
  });

  it('keeps imported staff who already have a login', async () => {
    const { svc, m } = setup();
    const out = await svc.commit('staff', CTX, [{ firstName: 'A', lastName: 'B' }, { firstName: 'C', lastName: 'D' }]);
    m.staff.docs[0].userId = new Types.ObjectId();
    const res = await svc.undo(out.batchId, CTX);
    expect(res.removed).toBe(1);
    expect(res.notes.join()).toMatch(/already have a login/);
  });
});

describe('MigrationService - guards', () => {
  it('rejects unknown types and oversized chunks', async () => {
    const { svc } = setup();
    await expect(svc.preview('books', CTX, [{}])).rejects.toThrow(BadRequestException);
    await expect(svc.preview('opening_dues', CTX, new Array(501).fill({}))).rejects.toThrow(/at most 500/);
    await expect(svc.preview('opening_dues', CTX, [])).rejects.toThrow(/No rows/);
  });

  it('will not add to another school\'s batch', async () => {
    const { svc } = setup();
    const out = await svc.commit('opening_dues', CTX, [{ student: 'GR-1', amount: '1' }], { asOfDate: '31/10/2026' });
    await expect(svc.commit('opening_dues', { ...CTX, schoolSlug: 'other' }, [{ student: 'GR-1', amount: '1' }], {}, out.batchId)).rejects.toThrow(/not found/);
  });
});
