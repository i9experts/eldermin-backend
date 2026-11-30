import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { validateConfig, buildMatch, projection, flatSort, cellValue, groupStages, groupColumns, groupRow, localDayStart } from './report-query';
import { visibleDatasets, DATASETS } from './report-datasets';
import { nextRunAt } from './reports.service';

const ADMIN = 'admin', TEACHER = 'teacher', FINANCE = 'finance_manager', HR = 'hr_manager', PRINCIPAL = 'principal';

describe('catalogue access', () => {
  it('shows each role only its datasets and fields', () => {
    const keys = (role: string) => visibleDatasets(role).map((d) => d.key);
    expect(keys(ADMIN)).toEqual(DATASETS.map((d) => d.key));
    expect(keys(FINANCE)).toEqual(['students', 'fee_invoices', 'fee_payments']);
    expect(keys(HR)).toEqual(['staff']);
    expect(keys(TEACHER)).toEqual([]);
    const staffFields = (role: string) => visibleDatasets(role).find((d) => d.key === 'staff')!.fields.map((f) => f.key);
    expect(staffFields(HR)).toContain('salary');
    expect(staffFields(PRINCIPAL)).not.toContain('salary');
  });
});

describe('validateConfig', () => {
  it('rejects unknown datasets, fields, operators and roles', () => {
    expect(() => validateConfig({ dataset: 'users', columns: ['x'] }, ADMIN)).toThrow(BadRequestException);
    expect(() => validateConfig({ dataset: 'students', columns: ['password'] }, ADMIN)).toThrow(/Unknown column/);
    expect(() => validateConfig({ dataset: 'students', columns: ['name'], filters: [{ field: 'name', op: 'gt', value: 1 }] }, ADMIN)).toThrow(/can't be used on Name/);
    expect(() => validateConfig({ dataset: 'fee_invoices', columns: ['month'] }, TEACHER)).toThrow(ForbiddenException);
    expect(() => validateConfig({ dataset: 'staff', columns: ['salary'] }, PRINCIPAL)).toThrow(/Salary/);
    expect(() => validateConfig({ dataset: 'students', columns: [] }, ADMIN)).toThrow(/at least one column/);
  });

  it('only allows sensible grouping and summaries', () => {
    expect(() => validateConfig({ dataset: 'students', columns: [], groupBy: [{ field: 'name' }] }, ADMIN)).toThrow(/group by Name/);
    expect(() => validateConfig({ dataset: 'students', columns: [], groupBy: [{ field: 'grade' }], aggregates: [{ fn: 'sum', field: 'grade' }] }, ADMIN)).toThrow(/number field/);
    const v = validateConfig({ dataset: 'fee_invoices', columns: [], groupBy: [{ field: 'grade' }], aggregates: [{ fn: 'count' }, { fn: 'sum', field: 'balanceDue' }] }, FINANCE);
    expect(v.aggregates.map((a) => [a.alias, a.label])).toEqual([['count', 'Count'], ['sum_balanceDue', 'Total Balance']]);
    expect(validateConfig({ dataset: 'students', columns: [], groupBy: [{ field: 'grade' }] }, ADMIN).aggregates[0].fn).toBe('count');
  });

  it('checks sort fields', () => {
    expect(() => validateConfig({ dataset: 'students', columns: ['name'], sort: { field: 'guardianName', dir: 'asc' } }, ADMIN)).toThrow(/sort/);
    expect(validateConfig({ dataset: 'students', columns: ['name'], sort: { field: 'grade', dir: 'desc' } }, ADMIN).sort).toEqual({ field: 'grade', dir: 'desc' });
  });
});

describe('buildMatch', () => {
  const m = (filters: any[], dataset = 'students', now?: Date) => buildMatch(validateConfig({ dataset, columns: ['name'], filters } as any, ADMIN), now);

  it('escapes text so it is searched literally', () => {
    const [q] = m([{ field: 'city', op: 'contains', value: 'a.*(b' }]);
    expect((q.city as RegExp).source).toBe('a\\.\\*\\(b');
    expect((q.city as RegExp).flags).toBe('i');
  });

  it('searches a name across first and last name, word by word', () => {
    const [q] = m([{ field: 'name', op: 'contains', value: 'ali khan' }]);
    expect(q.$and).toHaveLength(2);
    expect(q.$and[0].$or.map((x: any) => Object.keys(x)[0])).toEqual(['firstName', 'lastName']);
  });

  it('matches class names exactly, ignoring case', () => {
    const [q] = m([{ field: 'grade', op: 'in', value: ['Grade 3', 'Grade 4'] }]);
    const res = q.$or.map((x: any) => x.currentGrade as RegExp);
    expect(res.map((r: RegExp) => r.test('grade 3 '))).toEqual([true, false]);
    expect(res[0].test('Grade 30')).toBe(false);
  });

  it('only accepts listed enum values', () => {
    expect(() => m([{ field: 'status', op: 'in', value: ['active', '$where'] }])).toThrow(/isn't an option/);
    expect(m([{ field: 'status', op: 'in', value: ['active'] }])[0]).toEqual({ status: { $in: ['active'] } });
  });

  it('turns dates into school-local (UTC+5) day ranges', () => {
    expect(localDayStart('2026-11-30').toISOString()).toBe('2026-11-29T19:00:00.000Z');
    const [on] = m([{ field: 'admissionDate', op: 'on', value: '2026-11-30' }]);
    expect(on.admissionDate.$gte.toISOString()).toBe('2026-11-29T19:00:00.000Z');
    expect(on.admissionDate.$lt.toISOString()).toBe('2026-11-30T19:00:00.000Z');
    const [btw] = m([{ field: 'admissionDate', op: 'between', value: '2026-01-01', value2: '2026-01-31' }]);
    expect(btw.admissionDate.$lt.toISOString()).toBe('2026-01-31T19:00:00.000Z');
    expect(() => m([{ field: 'admissionDate', op: 'on', value: 'yesterday' }])).toThrow(/not a date/);
  });

  it('works out rolling dates from "now" in school time', () => {
    // 30 Nov 2026 22:00 UTC is already 1 Dec in Pakistan.
    const now = new Date('2026-11-30T22:00:00Z');
    const [month] = m([{ field: 'admissionDate', op: 'thisMonth' }], 'students', now);
    expect(month.admissionDate.$gte.toISOString()).toBe('2026-11-30T19:00:00.000Z');
    const [last] = m([{ field: 'admissionDate', op: 'lastMonth' }], 'students', now);
    expect(last.admissionDate.$gte.toISOString()).toBe('2026-10-31T19:00:00.000Z');
    const [n7] = m([{ field: 'admissionDate', op: 'lastNDays', value: 7 }], 'students', now);
    expect(n7.admissionDate.$gte.toISOString()).toBe('2026-11-24T19:00:00.000Z');
    expect(n7.admissionDate.$lt.toISOString()).toBe('2026-12-01T19:00:00.000Z');
  });

  it('handles numbers, booleans and "is set" fields', () => {
    const v = validateConfig({ dataset: 'fee_invoices', columns: ['month'], filters: [
      { field: 'balanceDue', op: 'gt', value: '1,000' },
      { field: 'carriedForward', op: 'isFalse' },
    ] }, FINANCE);
    expect(buildMatch(v)).toEqual([{ balanceDue: { $gt: 1000 } }, { rolledForwardInto: { $in: [null, ''] } }]);
    expect(() => buildMatch(validateConfig({ dataset: 'fee_invoices', columns: ['month'], filters: [{ field: 'balanceDue', op: 'gt', value: 'lots' }] }, FINANCE))).toThrow(/not a number/);
    expect(m([{ field: 'hostelResident', op: 'isFalse' }])).toEqual([{ hostelResident: { $ne: true } }]);
  });
});

describe('rows and grouping', () => {
  it('projects, sorts and formats rows', () => {
    const v = validateConfig({ dataset: 'students', columns: ['name', 'guardianPhone', 'campus', 'admissionDate', 'scholarshipHolder'] }, ADMIN);
    expect(projection(v)).toEqual({ firstName: 1, lastName: 1, guardians: 1, campusId: 1, admissionDate: 1, scholarshipHolder: 1 });
    expect(flatSort(v)).toEqual({ currentGrade: 1, _id: 1 });
    const doc = { firstName: 'Ayesha', lastName: 'Khan', campusId: 'c1', admissionDate: new Date('2024-08-01'), guardians: [{ name: 'Imran', phone: '1' }, { name: 'Nadia', phone: '2', isPrimary: true }] };
    const names = new Map([['c1', 'Main Campus']]);
    expect(v.columns.map((f) => cellValue(f, doc, names))).toEqual(['Ayesha Khan', '2', 'Main Campus', '2024-08-01T00:00:00.000Z', false]);
  });

  it('groups by class and month with totals', () => {
    const v = validateConfig({ dataset: 'fee_invoices', columns: [], groupBy: [{ field: 'grade' }, { field: 'dueDate', dateUnit: 'month' }], aggregates: [{ fn: 'count' }, { fn: 'sum', field: 'balanceDue' }], sort: { field: 'sum_balanceDue', dir: 'desc' } }, FINANCE);
    expect(groupStages(v)).toEqual([
      { $group: { _id: { g0: '$grade', g1: { $dateToString: { format: '%Y-%m', date: '$dueDate', timezone: '+05:00' } } }, count: { $sum: 1 }, sum_balanceDue: { $sum: '$balanceDue' } } },
      { $sort: { sum_balanceDue: -1 } },
    ]);
    expect(groupColumns(v).map((c) => c.label)).toEqual(['Class', 'Due Date (month)', 'Count', 'Total Balance']);
    expect(groupRow(v, { _id: { g0: 'Grade 3', g1: '2026-09' }, count: 4, sum_balanceDue: 1234.567 }, new Map())).toEqual({ grade: 'Grade 3', dueDate: '2026-09', count: 4, sum_balanceDue: 1234.57 });
  });
});

describe('nextRunAt', () => {
  const at = (iso: string) => new Date(iso);
  it('daily at 7am Pakistan time', () => {
    expect(nextRunAt({ frequency: 'daily', hour: 7 }, at('2026-11-30T01:00:00Z')).toISOString()).toBe('2026-11-30T02:00:00.000Z');
    expect(nextRunAt({ frequency: 'daily', hour: 7 }, at('2026-11-30T02:00:00Z')).toISOString()).toBe('2026-12-01T02:00:00.000Z');
  });
  it('weekly on Monday and monthly on the 1st', () => {
    // 30 Nov 2026 is a Monday.
    expect(nextRunAt({ frequency: 'weekly', dayOfWeek: 1, hour: 8 }, at('2026-11-30T05:00:00Z')).toISOString()).toBe('2026-12-07T03:00:00.000Z');
    expect(nextRunAt({ frequency: 'monthly', dayOfMonth: 1, hour: 9 }, at('2026-11-30T05:00:00Z')).toISOString()).toBe('2026-12-01T04:00:00.000Z');
  });
});
