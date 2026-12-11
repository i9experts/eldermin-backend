import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { PromotionService } from './promotion.service';
import { orderGrades, suggestNext, inferredRank } from './promotion.util';

describe('class ordering', () => {
  it('uses displayOrder when every class has one', () => {
    const g = orderGrades([{ _id: 1, name: 'Grade 2', displayOrder: 6 }, { _id: 2, name: 'Nursery', displayOrder: 2 }, { _id: 3, name: 'Grade 1', displayOrder: 5 }]);
    expect(g.map((x) => x.name)).toEqual(['Nursery', 'Grade 1', 'Grade 2']);
  });

  it('infers order from names otherwise', () => {
    const names = ['Class 10', 'KG-2', 'Grade 1', 'Playgroup', 'Nursery', 'Class 2', 'KG-1', 'O Level', 'Prep'];
    const g = orderGrades(names.map((name, i) => ({ _id: i, name })));
    expect(g.map((x) => x.name)).toEqual(['Playgroup', 'Nursery', 'KG-1', 'Prep', 'KG-2', 'Grade 1', 'Class 2', 'Class 10', 'O Level']);
    expect(inferredRank('Hifz Class')).toBeNull();
  });

  const grades = orderGrades([
    { _id: 1, name: 'Grade 3', displayOrder: 3, sections: [{ name: 'A' }, { name: 'B' }] },
    { _id: 2, name: 'Grade 4', displayOrder: 4, sections: [{ name: 'A' }, { name: 'B' }] },
    { _id: 3, name: 'Grade 5', displayOrder: 5, sections: [{ name: 'Blue' }] },
    { _id: 4, name: 'Grade 6', displayOrder: 6, campusId: 'north', sections: [] },
  ]);

  it('suggests the next class, keeping the section name', () => {
    expect(suggestNext(grades, 'grade-3', 'B', null)).toEqual({ toGrade: 'Grade 4', toSection: 'B', unknownGrade: false });
  });

  it('uses the only section when the next class has one', () => {
    expect(suggestNext(grades, 'Grade 4', 'A', null).toSection).toBe('Blue');
  });

  it('treats the top class for a campus as graduating, and flags unknown classes', () => {
    expect(suggestNext(grades, 'Grade 5', 'Blue', 'south')).toEqual({ toGrade: null, toSection: '', unknownGrade: false });
    expect(suggestNext(grades, 'Grade 5', 'Blue', 'north').toGrade).toBe('Grade 6');
    expect(suggestNext(grades, 'Hifz', 'A', null).unknownGrade).toBe(true);
  });
});

// ── in-memory models ─────────────────────────────────────────────────────────
const eq = (a: any, b: any) => String(a ?? null) === String(b ?? null);
function matches(doc: any, filter: any): boolean {
  return Object.entries(filter || {}).every(([k, c]: [string, any]) => {
    const v = doc[k];
    if (c instanceof RegExp) return c.test(String(v ?? ''));
    if (c && typeof c === 'object' && !(c instanceof Types.ObjectId)) {
      if ('$in' in c) return c.$in.some((x: any) => eq(v, x));
      if ('$nin' in c) return !c.$nin.some((x: any) => eq(v, x));
      if ('$ne' in c) return !eq(v, c.$ne);
    }
    if (c === null) return v === null || v === undefined;
    return eq(v, c);
  });
}
function fake(initial: any[] = [], opts: { docs?: boolean } = {}) {
  const docs: any[] = initial.map((d) => ({ _id: new Types.ObjectId(), ...d }));
  const live = (d: any) => (opts.docs && d ? Object.assign(d, { save: async () => d, markModified: () => undefined }) : d);
  const q = (v: any) => ({ lean: () => Promise.resolve(Array.isArray(v) ? v.map((x) => ({ ...x })) : v && { ...v }), sort: () => q(v), then: (r: any, j: any) => Promise.resolve(v).then(r, j) });
  const apply = (d: any, u: any) => { for (const [k, v] of Object.entries(u.$set || {})) d[k] = v; };
  return {
    docs,
    find: jest.fn((f: any) => q(docs.filter((d) => matches(d, f)))),
    findOne: jest.fn((f: any) => q(live(docs.find((d) => matches(d, f)) ?? null))),
    create: jest.fn(async (d: any) => { const doc = live({ _id: new Types.ObjectId(), status: 'in_progress', promoted: 0, retained: 0, graduated: 0, changes: [], notes: [], ...d }); docs.push(doc); return doc; }),
    insertMany: jest.fn(async (arr: any[]) => { docs.push(...arr.map((d) => ({ _id: new Types.ObjectId(), ...d }))); return arr; }),
    bulkWrite: jest.fn(async (ops: any[]) => {
      let matched = 0;
      for (const o of ops) { const d = docs.find((x) => matches(x, o.updateOne.filter)); if (d) { matched++; apply(d, o.updateOne.update); } }
      return { matchedCount: matched };
    }),
    updateOne: jest.fn(async (f: any, u: any) => {
      const d = docs.find((x) => matches(x, f)); if (!d) return {};
      apply(d, u);
      for (const [k, v] of Object.entries(u.$inc || {})) d[k] = (d[k] || 0) + (v as number);
      for (const [k, v] of Object.entries(u.$push || {})) d[k] = [...(d[k] || []), ...((v as any).$each ?? [v])];
      return {};
    }),
    updateMany: jest.fn(async (f: any, u: any) => { docs.filter((x) => matches(x, f)).forEach((d) => apply(d, u)); return {}; }),
    deleteMany: jest.fn(async (f: any) => { const keep = docs.filter((d) => !matches(d, f)); docs.splice(0, docs.length, ...keep); return {}; }),
  };
}

const CTX = { schoolSlug: 's', userName: 'Admin' };
const st = (firstName: string, grade: string, section: string, extra: any = {}) =>
  ({ firstName, lastName: 'Khan', currentGrade: grade, currentSection: section, currentAcademicYear: '2025-26', currentRollNumber: '9', status: 'active', schoolSlug: 's', ...extra });

function setup(students = [
  st('Zara', 'Grade 3', 'A'), st('Ali', 'Grade 3', 'A'), st('Hina', 'Grade 3', 'A'),
  st('Omar', 'Grade 5', 'Blue'), st('Sana', 'Grade 4', 'B', { currentAcademicYear: '2026-27' }),
  st('Gone', 'Grade 3', 'A', { status: 'transferred' }),
]) {
  const m = {
    batch: fake([], { docs: true }),
    student: fake(students),
    history: fake(),
    year: fake([
      { schoolSlug: 's', name: '2025-26', startDate: new Date('2025-08-01'), isCurrent: true },
      { schoolSlug: 's', name: '2026-27', startDate: new Date('2026-08-01'), isCurrent: false },
    ]),
    grade: fake([
      { schoolSlug: 's', name: 'Grade 3', displayOrder: 3, sections: [{ name: 'A' }] },
      { schoolSlug: 's', name: 'Grade 4', displayOrder: 4, sections: [{ name: 'A' }, { name: 'B' }] },
      { schoolSlug: 's', name: 'Grade 5', displayOrder: 5, sections: [{ name: 'Blue' }] },
    ]),
    campus: fake(),
    term: fake(),
    card: fake(),
  };
  const svc = new PromotionService(m.batch as any, m.student as any, m.history as any, m.year as any, m.grade as any, m.campus as any, m.term as any, m.card as any);
  const id = (name: string) => String(m.student.docs.find((s) => s.firstName === name)._id);
  return { svc, m, id };
}

describe('PromotionService.plan', () => {
  it('groups active students by class with suggestions from results', async () => {
    const { svc, m, id } = setup();
    m.term.docs.push({ schoolSlug: 's', academicYear: '2025-26', studentId: new Types.ObjectId(id('Hina')), term: 'Term 3', overallResult: 'fail', overallPercentage: 28 });
    const plan = await svc.plan('s', '2025-26', '2026-27');
    expect(plan.totals).toEqual({ students: 4, classes: 2 });
    const [g3, g5] = plan.classes;
    expect(g3).toMatchObject({ grade: 'Grade 3', section: 'A', toGrade: 'Grade 4', toSection: 'A', isTopClass: false });
    expect(g3.students.map((s: any) => [s.name, s.suggested])).toEqual([['Ali Khan', 'promote'], ['Hina Khan', 'retain'], ['Zara Khan', 'promote']]);
    expect(g3.students[1].result).toMatchObject({ result: 'fail', percentage: 28, source: 'Term 3 report card' });
    expect(g5).toMatchObject({ grade: 'Grade 5', toGrade: null, isTopClass: true });
    expect(g5.students[0].suggested).toBe('graduate');
  });

  it('needs the new year to exist and come later', async () => {
    const { svc } = setup();
    await expect(svc.plan('s', '2025-26', '2027-28')).rejects.toThrow(/Create it in Institution/);
    await expect(svc.plan('s', '2026-27', '2025-26')).rejects.toThrow(/later year/);
    await expect(svc.plan('s', '2025-26', '2025-26')).rejects.toThrow(BadRequestException);
  });
});

describe('PromotionService.commit / finish / undo', () => {
  it('moves students, writes history, renumbers rolls, makes the year current, and undoes cleanly', async () => {
    const { svc, m, id } = setup();
    // A new admission already in Grade 4 A for 2026-27 with roll 1.
    m.student.docs.push({ _id: new Types.ObjectId(), ...st('New', 'Grade 4', 'A', { currentAcademicYear: '2026-27', currentRollNumber: '1' }) });

    const first = await svc.commit(CTX, '2025-26', '2026-27', [
      { studentId: id('Zara'), action: 'promote', toGrade: 'grade 4', toSection: 'a' },
      { studentId: id('Ali'), action: 'promote', toGrade: 'Grade 4', toSection: 'A' },
      { studentId: id('Hina'), action: 'retain' },
    ]);
    expect(first).toMatchObject({ promoted: 2, retained: 1, graduated: 0, errors: [] });
    const second = await svc.commit(CTX, '2025-26', '2026-27', [{ studentId: id('Omar'), action: 'graduate' }], first.batchId);
    expect(second.batchId).toBe(first.batchId);

    const s = (n: string) => m.student.docs.find((x) => x.firstName === n);
    expect(s('Zara')).toMatchObject({ currentGrade: 'Grade 4', currentSection: 'A', currentAcademicYear: '2026-27' });
    expect(s('Hina')).toMatchObject({ currentGrade: 'Grade 3', currentSection: 'A', currentAcademicYear: '2026-27' });
    expect(s('Omar')).toMatchObject({ status: 'graduated', currentGrade: 'Grade 5' });
    expect(m.history.docs.map((h) => [h.gradeLevelName, h.promotionStatus, h.yearLabel, h.isLocked])).toEqual([
      ['Grade 3', 'promoted', '2025-26', true], ['Grade 3', 'promoted', '2025-26', true], ['Grade 3', 'retained', '2025-26', true], ['Grade 5', 'graduated', '2025-26', true],
    ]);

    const done = await svc.finish(CTX, first.batchId, { rollNumbers: 'alphabetical', makeCurrent: true });
    expect(done.notes).toContain('2026-27 is now the current academic year');
    // After the new admission's roll 1, alphabetically: Ali 2, Zara 3. Hina alone in Grade 3 A → 1.
    expect([s('Ali').currentRollNumber, s('Zara').currentRollNumber, s('Hina').currentRollNumber, s('New').currentRollNumber]).toEqual(['2', '3', '1', '1']);
    expect(m.year.docs.find((y) => y.name === '2026-27').isCurrent).toBe(true);
    expect(m.year.docs.find((y) => y.name === '2025-26').isCurrent).toBe(false);
    await expect(svc.finish(CTX, first.batchId, {})).rejects.toThrow(/already finished/);

    // Someone moves Zara to section B afterwards - undo must leave her alone.
    s('Zara').currentSection = 'B';
    const undo = await svc.undo(CTX, first.batchId);
    expect(undo).toMatchObject({ restored: 3, kept: 1 });
    expect(undo.notes.join(' ')).toMatch(/Zara Khan/);
    expect(undo.notes.join(' ')).toMatch(/still the current year/);
    expect(s('Ali')).toMatchObject({ currentGrade: 'Grade 3', currentAcademicYear: '2025-26', currentRollNumber: '9' });
    expect(s('Omar')).toMatchObject({ status: 'active' });
    expect(s('Zara')).toMatchObject({ currentGrade: 'Grade 4', currentSection: 'B' });
    expect(m.history.docs).toHaveLength(0);
    await expect(svc.undo(CTX, first.batchId)).rejects.toThrow(/already undone/);
  });

  it('reports bad decisions per student without stopping the rest', async () => {
    const { svc, id, m } = setup();
    const res = await svc.commit(CTX, '2025-26', '2026-27', [
      { studentId: id('Zara'), action: 'promote', toGrade: 'Grade 9' },
      { studentId: id('Ali'), action: 'promote', toGrade: 'Grade 4' },
      { studentId: id('Hina'), action: 'promote', toGrade: 'Grade 4', toSection: 'C' },
      { studentId: id('Sana'), action: 'promote', toGrade: 'Grade 5', toSection: 'Blue' },
      { studentId: id('Gone'), action: 'promote', toGrade: 'Grade 4', toSection: 'A' },
      { studentId: id('Omar'), action: 'skip' as any },
      { studentId: new Types.ObjectId().toString(), action: 'promote' },
    ]);
    expect(res.promoted).toBe(0);
    expect(res.errors.map((e) => e.message)).toEqual([
      'Class "Grade 9" doesn\'t exist in Classes & Sections',
      'Choose a section of Grade 4',
      'Grade 4 has no section "C"',
      'Already in 2026-27',
      'Student is transferred, not active',
      'Unknown action "skip"',
      'Student not found',
    ]);
    expect(m.history.docs).toHaveLength(0);
  });

  it('keeps a history record a teacher already wrote', async () => {
    const { svc, id, m } = setup();
    m.history.docs.push({ _id: new Types.ObjectId(), schoolSlug: 's', studentId: new Types.ObjectId(id('Ali')), yearLabel: '2025-26', teacherComment: 'Excellent' });
    await svc.commit(CTX, '2025-26', '2026-27', [{ studentId: id('Ali'), action: 'promote', toGrade: 'Grade 4', toSection: 'A' }]);
    expect(m.history.docs).toHaveLength(1);
    expect(m.history.docs[0].teacherComment).toBe('Excellent');
  });

  it('allows only one promotion in progress per year, and clears rolls when asked', async () => {
    const { svc, id, m } = setup();
    const a = await svc.commit(CTX, '2025-26', '2026-27', [{ studentId: id('Ali'), action: 'promote', toGrade: 'Grade 4', toSection: 'A' }]);
    await expect(svc.commit(CTX, '2025-26', '2026-27', [{ studentId: id('Zara'), action: 'promote', toGrade: 'Grade 4', toSection: 'A' }])).rejects.toThrow(/already in progress/);
    const plan = await svc.plan('s', '2025-26', '2026-27');
    expect(plan.inProgressBatchId).toBe(a.batchId);
    await svc.finish(CTX, a.batchId, { rollNumbers: 'clear' });
    expect(m.student.docs.find((x) => x.firstName === 'Ali').currentRollNumber).toBe('');
  });

  it('will not touch another school\'s promotion', async () => {
    const { svc, id } = setup();
    const a = await svc.commit(CTX, '2025-26', '2026-27', [{ studentId: id('Ali'), action: 'promote', toGrade: 'Grade 4', toSection: 'A' }]);
    await expect(svc.undo({ ...CTX, schoolSlug: 'other' }, a.batchId)).rejects.toThrow(/not found/);
  });
});
