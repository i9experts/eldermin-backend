import { parseAmount, parseDate, parseMonth, parsePaymentMethod, identifierKey, namesRoughlyMatch } from './migration-parse.util';
import { StudentMatcher } from './student-matcher';

const ymd = (d: Date | null) => d && d.toISOString().slice(0, 10);

describe('migration parsers', () => {
  it('reads amounts the way schools write them', () => {
    expect(parseAmount('3,500')).toBe(3500);
    expect(parseAmount('Rs. 3500/-')).toBe(3500);
    expect(parseAmount('PKR 1,250.50')).toBe(1250.5);
    expect(parseAmount(4200)).toBe(4200);
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('-500')).toBeNull();
    expect(parseAmount('abc')).toBeNull();
  });

  it('reads day-first, ISO, named-month and Excel-serial dates', () => {
    expect(ymd(parseDate('31/10/2026'))).toBe('2026-10-31');
    expect(ymd(parseDate('5-3-26'))).toBe('2026-03-05');
    expect(ymd(parseDate('2026-10-31'))).toBe('2026-10-31');
    expect(ymd(parseDate('12 Mar 2026'))).toBe('2026-03-12');
    expect(ymd(parseDate(46000))).toBe('2025-12-09');
    expect(parseDate('31/02/2026')).toBeNull();
    expect(parseDate('13/13/2026')).toBeNull();
  });

  it('reads billing months in common spellings', () => {
    for (const v of ['2026-03', '2026/3', '03/2026', '3-2026', 'Mar 2026', 'March-26', "Mar'26", '2026 March', '15/03/2026']) {
      expect(parseMonth(v)).toBe('2026-03');
    }
    expect(parseMonth('Smarch 2026')).toBeNull();
    expect(parseMonth('2026-13')).toBeNull();
  });

  it('maps payment methods', () => {
    expect(parsePaymentMethod('')).toBe('cash');
    expect(parsePaymentMethod('JazzCash')).toBe('mobile_wallet');
    expect(parsePaymentMethod('Cheque #123')).toBe('cheque');
    expect(parsePaymentMethod('Bank Deposit')).toBe('bank_transfer');
    expect(parsePaymentMethod('IBFT')).toBe('online');
    expect(parsePaymentMethod('barter')).toBeNull();
  });

  it('normalises identifiers', () => {
    expect(identifierKey('GR-0012')).toBe(identifierKey('gr 12'));
    expect(identifierKey(' 0045 ')).toBe('45');
    expect(identifierKey('')).toBe('');
  });

  it('compares names loosely, ignoring common prefixes', () => {
    expect(namesRoughlyMatch('Muhammad Ali Khan', 'Ali Raza')).toBe(true);
    expect(namesRoughlyMatch('Ayesha', 'Fatima Noor')).toBe(false);
    expect(namesRoughlyMatch('', 'anyone')).toBe(true);
  });
});

describe('StudentMatcher', () => {
  const m = new StudentMatcher([
    { _id: 'a', firstName: 'Ayesha', lastName: 'Khan', grNo: 'GR-012', admissionNumber: 'ADM-2024-0001', studentId: 'STU-2024-1111', currentGrade: 'Grade 3', status: 'active' },
    { _id: 'b', firstName: 'Bilal', lastName: 'Ahmed', grNo: '77', admissionNumber: 'ADM-2024-0002', studentId: 'STU-2024-2222' },
    { _id: 'c', firstName: 'Sara', lastName: 'Ahmed', grNo: '77', admissionNumber: 'ADM-2024-0003', studentId: 'STU-2024-3333' },
  ]);

  it('finds a student by GR, admission number or student ID', () => {
    for (const id of ['gr 12', 'ADM-2024-0001', 'stu-2024-1111']) {
      const r = m.match(id);
      expect(r.ok && r.student._id).toBe('a');
    }
  });

  it('reports an unknown number', () => {
    const r = m.match('GR-999');
    expect(r.ok).toBe(false);
  });

  it('reports a number shared by two students unless the name settles it', () => {
    const amb = m.match('77');
    expect(amb.ok).toBe(false);
    const byName = m.match('77', 'Sara');
    expect(byName.ok && byName.student._id).toBe('c');
  });

  it('warns when the row name does not look like the student', () => {
    const r = m.match('GR-012', 'Zainab Raza');
    expect(r.ok && r.warning).toMatch(/doesn't look like Ayesha Khan/);
  });
});
