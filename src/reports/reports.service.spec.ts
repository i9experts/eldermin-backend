import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Types } from 'mongoose';
import * as XLSX from 'xlsx';
import { ReportsService } from './reports.service';

// Fake models: capture the queries the service builds and return canned docs.
function model(docs: any[] = [], extra: any = {}) {
  const calls: any = { find: [], count: [], aggregate: [], distinct: [] };
  const chain = (v: any): any => ({ sort: () => chain(v), limit: () => chain(v), lean: () => Promise.resolve(v), allowDiskUse: () => Promise.resolve(v), then: (r: any, j: any) => Promise.resolve(v).then(r, j) });
  return {
    calls,
    find: jest.fn((m: any, p?: any) => { calls.find.push([m, p]); return chain(docs); }),
    countDocuments: jest.fn(async (m: any) => { calls.count.push(m); return docs.length; }),
    aggregate: jest.fn((pipe: any[]) => { calls.aggregate.push(pipe); return chain(extra.aggregate ?? [{ totalAmount: 15000, balanceDue: 4000 }]); }),
    distinct: jest.fn(async (p: string, m: any) => { calls.distinct.push([p, m]); return extra.distinct ?? []; }),
    findOne: jest.fn(() => chain(extra.findOne ?? null)),
    ...extra.methods,
  };
}

function savedModel() {
  const docs: any[] = [];
  const wrap = (d: any) => Object.assign(d, { save: jest.fn(async () => d), markModified: jest.fn() });
  return {
    docs,
    create: jest.fn(async (d: any) => { const doc = wrap({ _id: new Types.ObjectId(), ...d }); docs.push(doc); return doc; }),
    findOne: jest.fn(async (f: any) => docs.find((d) => String(d._id) === String(f._id) && d.schoolSlug === f.schoolSlug) ?? null),
    find: jest.fn((f: any) => ({ sort: () => ({ limit: () => ({ lean: async () => docs.filter((d) => d.schoolSlug === f.schoolSlug && (d.ownerId === f.$or[0].ownerId || d.shared)) }) }) })),
    deleteOne: jest.fn(async () => ({})),
    updateOne: jest.fn(async (_f: any, u: any) => { Object.assign(docs[0].schedule, Object.fromEntries(Object.entries(u.$set).map(([k, v]) => [k.replace('schedule.', ''), v]))); return {}; }),
  };
}

const ADMIN = { userId: 'u1', name: 'Admin', role: 'institution_owner', schoolSlug: 's', tenantId: '64b0000000000000000000aa' };
const CAMPUS_ADMIN = { userId: 'u2', name: 'Campus Admin', role: 'admin', campusId: 'c1', schoolSlug: 's' };

function setup(studentDocs: any[] = [], opts: { invoices?: any[] } = {}) {
  const m = {
    saved: savedModel(),
    student: model(studentDocs, { distinct: ['Grade 3', 'Grade 1', '', null, 'Grade 10'] }),
    staff: model(),
    invoice: model(opts.invoices ?? []),
    payment: model(),
    attendance: model(),
    mark: model(),
    applicant: model(),
    campus: model([{ _id: 'c1', name: 'Main Campus' }, { _id: 'c2', name: 'North Campus' }]),
    tenant: model([], { findOne: { displayName: 'Deenway School' } }),
  };
  const email = { sendEmailWithAttachment: jest.fn(async () => ({ sent: true })) };
  const svc = new ReportsService(m.saved as any, m.student as any, m.staff as any, m.invoice as any, m.payment as any, m.attendance as any, m.mark as any, m.applicant as any, m.campus as any, m.tenant as any, email as any);
  return { svc, m, email };
}

describe('ReportsService.run', () => {
  it('scopes to the school and formats rows', async () => {
    const { svc, m } = setup([{ firstName: 'Ayesha', lastName: 'Khan', currentGrade: 'Grade 3', campusId: 'c2' }]);
    const res = await svc.run({ dataset: 'students', columns: ['name', 'grade', 'campus'], filters: [{ field: 'grade', op: 'in', value: ['Grade 3'] }] }, ADMIN);
    expect(res.rows).toEqual([{ name: 'Ayesha Khan', grade: 'Grade 3', campus: 'North Campus' }]);
    expect(res.total).toBe(1);
    const [match] = m.student.calls.find[0];
    expect(match.$and[0]).toEqual({ schoolSlug: 's' });
    expect(match.$and).toHaveLength(2); // owner sees every campus
  });

  it('keeps a campus-level user to their own campus', async () => {
    const { svc, m } = setup();
    await svc.run({ dataset: 'students', columns: ['name'] }, CAMPUS_ADMIN);
    expect(m.student.calls.find[0][0].$and).toContainEqual({ campusId: 'c1' });
  });

  it('scopes via the student when a record has no campus of its own', async () => {
    const sid = new Types.ObjectId();
    const { svc, m } = setup([{ _id: sid }]);
    await svc.run({ dataset: 'attendance', columns: ['studentName'] }, CAMPUS_ADMIN);
    expect(m.attendance.calls.find[0][0].$and).toContainEqual({ studentId: { $in: [sid] } });
  });

  it('refuses a campus-level user with no campus', async () => {
    const { svc } = setup();
    await expect(svc.run({ dataset: 'students', columns: ['name'] }, { ...CAMPUS_ADMIN, campusId: undefined })).rejects.toThrow(ForbiddenException);
  });

  it('scopes staff by organisation and excludes deleted invoices', async () => {
    const { svc, m } = setup();
    await svc.run({ dataset: 'staff', columns: ['name'] }, ADMIN);
    expect(String(m.staff.calls.find[0][0].$and[0].tenantId)).toBe(ADMIN.tenantId);
    await svc.run({ dataset: 'fee_invoices', columns: ['month', 'totalAmount', 'balanceDue'] }, ADMIN);
    expect(m.invoice.calls.find[0][0].$and[1]).toEqual({ isDeleted: { $ne: true } });
  });

  it('adds column totals over every matching record', async () => {
    const { svc } = setup([], { invoices: [{ month: '2026-09', totalAmount: 5000, balanceDue: 0 }] });
    const res = await svc.run({ dataset: 'fee_invoices', columns: ['month', 'totalAmount', 'balanceDue'] }, ADMIN);
    expect(res.totals).toEqual({ totalAmount: 15000, balanceDue: 4000 });
  });

  it('runs grouped reports through an aggregation', async () => {
    const { svc, m } = setup();
    m.invoice.aggregate.mockImplementationOnce((pipe: any[]) => { m.invoice.calls.aggregate.push(pipe); return { allowDiskUse: async () => [{ _id: { g0: 'Grade 3' }, count: 2, sum_balanceDue: 3000 }] }; });
    const res = await svc.run({ dataset: 'fee_invoices', columns: [], groupBy: [{ field: 'grade' }], aggregates: [{ fn: 'count' }, { fn: 'sum', field: 'balanceDue' }] }, ADMIN);
    expect(res.grouped).toBe(true);
    expect(res.rows).toEqual([{ grade: 'Grade 3', count: 2, sum_balanceDue: 3000 }]);
    expect(m.invoice.calls.aggregate[0][0].$match.$and[0]).toEqual({ schoolSlug: 's' });
  });
});

describe('ReportsService.distinctValues', () => {
  it('lists stored values sorted naturally, skipping blanks', async () => {
    const { svc } = setup();
    expect((await svc.distinctValues('students', 'grade', ADMIN)).map((x) => x.value)).toEqual(['Grade 1', 'Grade 3', 'Grade 10']);
  });
  it('lists only the user\'s own campus', async () => {
    const { svc } = setup();
    expect(await svc.distinctValues('students', 'campus', CAMPUS_ADMIN)).toEqual([{ value: 'c1', label: 'Main Campus' }]);
  });
});

describe('saved reports', () => {
  const cfg = { dataset: 'students', columns: ['name', 'grade'] };

  it('saves, shares and restricts editing to the owner or an admin', async () => {
    const { svc } = setup();
    const r = await svc.createSaved({ ...CAMPUS_ADMIN, role: 'vice_principal' }, { name: 'Class list', config: cfg, shared: true });
    expect(r.ownerScope).toEqual({ role: 'vice_principal', campusId: 'c1', tenantId: undefined });
    const other = { userId: 'u9', role: 'academic_coordinator', campusId: 'c1', schoolSlug: 's' };
    expect((await svc.listSaved(other))[0]).toMatchObject({ name: 'Class list', canEdit: false });
    await expect(svc.updateSaved(String(r._id), other, { name: 'Mine now' })).rejects.toThrow(/Only the person/);
    await svc.updateSaved(String(r._id), ADMIN, { name: 'Renamed' });
    expect(r.name).toBe('Renamed');
    expect(r.ownerScope.role).toBe('vice_principal'); // an admin's edit doesn't change whose access it runs with
  });

  it('hides private reports and other schools\' reports', async () => {
    const { svc } = setup();
    const r = await svc.createSaved(ADMIN, { name: 'Private', config: cfg });
    await expect(svc.runSaved(String(r._id), { ...CAMPUS_ADMIN, userId: 'u5' })).rejects.toThrow(NotFoundException);
    await expect(svc.runSaved(String(r._id), { ...ADMIN, schoolSlug: 'other' })).rejects.toThrow(NotFoundException);
  });

  it('validates the schedule', async () => {
    const { svc } = setup();
    await expect(svc.createSaved(ADMIN, { name: 'x', config: cfg, schedule: { enabled: true, frequency: 'weekly', recipients: [] } })).rejects.toThrow(/at least one email/);
    await expect(svc.createSaved(ADMIN, { name: 'x', config: cfg, schedule: { enabled: true, frequency: 'weekly', recipients: 'not-an-email' } })).rejects.toThrow(/not an email/);
    const r = await svc.createSaved(ADMIN, { name: 'x', config: cfg, schedule: { enabled: true, frequency: 'weekly', dayOfWeek: 9, hour: 30, recipients: 'a@b.pk, A@b.pk; c@d.pk' } });
    expect(r.schedule).toMatchObject({ enabled: true, frequency: 'weekly', dayOfWeek: 6, hour: 23, recipients: ['a@b.pk', 'c@d.pk'] });
    expect(r.schedule.nextRunAt).toBeInstanceOf(Date);
  });

  it('emails a due report as Excel with the owner\'s access, then schedules the next run', async () => {
    const { svc, m, email } = setup([{ firstName: 'Ayesha', lastName: 'Khan', currentGrade: 'Grade 3' }]);
    const r = await svc.createSaved(CAMPUS_ADMIN, { name: 'Weekly list', config: cfg, schedule: { enabled: true, frequency: 'weekly', dayOfWeek: 1, hour: 7, recipients: ['head@school.pk'] } });
    const now = new Date('2026-11-30T03:00:00Z');
    const status = await svc.sendScheduled(r as any, now);
    expect(status).toBe('Sent to 1 recipient(s)');
    expect(m.student.calls.find[0][0].$and).toContainEqual({ campusId: 'c1' });
    const mail = (email.sendEmailWithAttachment.mock.calls[0] as any[])[0];
    expect(mail.to).toEqual(['head@school.pk']);
    expect(mail.subject).toBe('Deenway School: Weekly list (30 Nov 2026)');
    const wb = XLSX.read(mail.attachment.content, { type: 'buffer' });
    expect(XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 })).toEqual([['Name', 'Class'], ['Ayesha Khan', 'Grade 3']]);
    expect(r.schedule.lastStatus).toBe('Sent to 1 recipient(s)');
    expect((r.schedule.nextRunAt as Date).toISOString()).toBe('2026-12-07T02:00:00.000Z');
  });

  it('records a failure instead of throwing', async () => {
    const { svc } = setup();
    const r = await svc.createSaved(ADMIN, { name: 'Fees', config: { dataset: 'fee_invoices', columns: ['month'] }, schedule: { enabled: true, frequency: 'daily', recipients: ['a@b.pk'] } });
    r.ownerScope.role = 'teacher'; // owner lost access since
    const status = await svc.sendScheduled(r as any, new Date());
    expect(status).toMatch(/^Failed: You don't have access to Fee Challans/);
  });
});
