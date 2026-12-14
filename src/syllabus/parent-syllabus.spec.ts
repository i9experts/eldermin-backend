import { SyllabusService } from './syllabus.service';
import { sectionOrWholeGrade } from '../common/utils/class-match.util';
import { syllabusCoverageView } from '../parent-portal/parent-portal.service';
import * as notify from '../common/utils/notify-guardians.util';

// Evaluates one { field: condition } clause the way Mongo would for the
// three shapes sectionOrWholeGrade produces (regex, $exists:false, null).
function clauseMatches(doc: any, clause: any): boolean {
  const [field, cond] = Object.entries(clause)[0] as [string, any];
  const has = Object.prototype.hasOwnProperty.call(doc, field);
  const v = doc[field];
  if (cond instanceof RegExp) return typeof v === 'string' && cond.test(v);
  if (cond === null) return v === null || !has;
  if (cond && cond.$exists === false) return !has;
  throw new Error('unexpected clause');
}
const visibleTo = (section: string, doc: any) => sectionOrWholeGrade(section).$or.some((c) => clauseMatches(doc, c));

describe('whole-grade syllabi reach every section (blank section bug)', () => {
  it('a syllabus saved with section "" (the web form\'s blank) is visible to a section-A student', () => {
    expect(visibleTo('A', { sectionName: '' })).toBe(true);
    expect(visibleTo('A', { sectionName: '   ' })).toBe(true);
  });
  it('missing / null still count as whole grade; the right section matches; another section does not', () => {
    expect(visibleTo('A', {})).toBe(true);
    expect(visibleTo('A', { sectionName: null })).toBe(true);
    expect(visibleTo('A', { sectionName: 'A' })).toBe(true);
    expect(visibleTo('A', { sectionName: 'Section A' })).toBe(true);
    expect(visibleTo('A', { sectionName: 'B' })).toBe(false);
  });
  it('can target another field name', () => {
    expect(Object.keys(sectionOrWholeGrade('A', 'section').$or[0])).toEqual(['section']);
  });
});

function build(existing: any) {
  const saved: any[] = []; const updates: any[] = [];
  function Model(this: any, payload: any) { this.save = async () => { saved.push(payload); return payload; }; }
  (Model as any).findOne = jest.fn(() => ({ select: () => ({ lean: async () => existing }), then: (r: any) => r(existing) }));
  (Model as any).findOneAndUpdate = jest.fn(async (_f: any, u: any) => { updates.push(u); return { ...existing }; });
  (Model as any).db = { collection: () => ({ findOne: async () => ({ slug: 'demo' }) }) };
  const studentFind = jest.fn(() => ({ select: () => ({ lean: async () => [{ _id: '64b000000000000000000001' }, { _id: '64b000000000000000000002' }] }) }));
  const svc: any = Object.create(SyllabusService.prototype);
  svc.syllabusModel = Model;
  svc.studentModel = { find: studentFind };
  svc.enrollmentModel = { find: () => ({ distinct: async () => ['64b000000000000000000009'] }) };
  return { svc: svc as SyllabusService, saved, updates, studentFind };
}
const admin = { role: 'admin', userId: 'U1', tenantId: 't' } as any;

describe('blank section is stored as "no section"', () => {
  it('create drops sectionName ""', async () => {
    const { svc, saved } = build({});
    await svc.create('64b0000000000000000000aa', 'i', 'U1', 'A', { subjectName: 'Urdu', gradeLevel: 'KG', sectionName: '', units: [] } as any, admin);
    expect('sectionName' in saved[0]).toBe(false);
  });
  it('create keeps a real section', async () => {
    const { svc, saved } = build({});
    await svc.create('64b0000000000000000000aa', 'i', 'U1', 'A', { subjectName: 'Urdu', gradeLevel: 'KG', sectionName: 'A', units: [] } as any, admin);
    expect(saved[0].sectionName).toBe('A');
  });
  it('update with sectionName "" unsets it instead of saving an empty string', async () => {
    const { svc, updates } = build({ _id: 'x', units: [] });
    await svc.update('t', 'x', { sectionName: '' } as any, admin);
    expect(updates[0].$set.sectionName).toBeUndefined();
    expect(updates[0].$unset).toEqual({ sectionName: '' });
  });
});

describe('publishing notifies the class\'s parents once', () => {
  afterEach(() => jest.restoreAllMocks());
  it('first publish notifies parents of the grade\'s active students (whole grade: no section filter)', async () => {
    const spy = jest.spyOn(notify, 'notifyGuardiansOfStudents').mockResolvedValue(2);
    const { svc, studentFind } = build({ _id: 's1', tenantId: '64b0000000000000000000aa', subjectName: 'Urdu', gradeLevel: 'KINDERGARTEN', sectionName: '', term: 'Term 1', publishedToStudents: false });
    const out: any = await svc.setPublished('t', 's1', true, 'Admin', admin);
    expect(out.publishedToStudents).toBe(true);
    const filter = (studentFind.mock.calls[0] as any[])[0];
    expect(filter.schoolSlug).toBe('demo');
    expect(filter.status).toBe('active');
    expect(filter.currentSection).toBeUndefined();
    expect(filter.currentGrade.test('Kindergarten')).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    const [, ids, notice] = spy.mock.calls[0];
    expect(ids).toHaveLength(2);
    expect(notice).toMatchObject({ schoolSlug: 'demo', type: 'syllabus', relatedEntityId: 's1', title: 'Urdu syllabus is now available' });
  });
  it('a section-specific syllabus only targets that section', async () => {
    jest.spyOn(notify, 'notifyGuardiansOfStudents').mockResolvedValue(1);
    const { svc, studentFind } = build({ _id: 's1', tenantId: '64b0000000000000000000aa', subjectName: 'Urdu', gradeLevel: 'Grade 1', sectionName: 'B', publishedToStudents: false });
    await svc.setPublished('t', 's1', true, 'Admin', admin);
    const filter = (studentFind.mock.calls[0] as any[])[0];
    expect(filter.currentSection.test('B')).toBe(true);
    expect(filter.currentSection.test('A')).toBe(false);
  });
  it('manual (elective) syllabi notify enrolled students only', async () => {
    const spy = jest.spyOn(notify, 'notifyGuardiansOfStudents').mockResolvedValue(1);
    const { svc, studentFind } = build({ _id: 's1', tenantId: '64b0000000000000000000aa', subjectName: 'Art', gradeLevel: 'Grade 1', enrollmentMode: 'manual', publishedToStudents: false });
    await svc.setPublished('t', 's1', true, 'Admin', admin);
    expect(studentFind).not.toHaveBeenCalled();
    expect(spy.mock.calls[0][1]).toEqual(['64b000000000000000000009']);
  });
  it('re-publishing an already published syllabus, or un-publishing, sends nothing', async () => {
    const spy = jest.spyOn(notify, 'notifyGuardiansOfStudents').mockResolvedValue(1);
    await build({ _id: 's1', tenantId: '64b0000000000000000000aa', gradeLevel: 'KG', publishedToStudents: true }).svc.setPublished('t', 's1', true, 'Admin', admin);
    const out: any = await build({ _id: 's1', tenantId: '64b0000000000000000000aa', gradeLevel: 'KG', publishedToStudents: true, publishedAt: new Date() }).svc.setPublished('t', 's1', false, 'Admin', admin);
    expect(spy).not.toHaveBeenCalled();
    expect(out.publishedToStudents).toBe(false);
    expect(out.publishedAt).toBeUndefined();
  });
  it('a notification failure never fails the publish', async () => {
    jest.spyOn(notify, 'notifyGuardiansOfStudents').mockRejectedValue(new Error('db down'));
    const out: any = await build({ _id: 's1', tenantId: '64b0000000000000000000aa', subjectName: 'Urdu', gradeLevel: 'KG', publishedToStudents: false }).svc.setPublished('t', 's1', true, 'Admin', admin);
    expect(out.publishedToStudents).toBe(true);
  });
});

describe('syllabusCoverageView (what parents and students see)', () => {
  const d = (s: string) => new Date(s);
  const base = {
    _id: 'syl', subjectName: 'Maths', teacherName: 'Ms A', term: 'Term 1', gradeLevel: 'KG', sectionName: '',
    units: [
      { unitNo: 1, unitName: 'Numbers', topics: [
        { topicNo: 1, topicName: 'Counting 1-10', isCovered: true, coveredDate: d('2026-11-02'), coveredBy: 'Ms A', notes: 'internal' },
        { topicNo: 2, topicName: 'Counting 11-50', isCovered: false, subTopics: [
          { subTopicNo: 1, subTopicName: '11-20', isCovered: true, coveredDate: d('2026-11-20') },
          { subTopicNo: 2, subTopicName: '21-50', isCovered: false },
        ] },
      ] },
      { unitNo: 2, unitName: 'Shapes', topics: [{ topicNo: 1, topicName: 'Circle', isCovered: false }] },
    ],
  };
  it('counts topics, or sub-topics where a topic has them, and reports the latest covered date', () => {
    const v: any = syllabusCoverageView(base);
    expect(v).toMatchObject({ totalTopics: 4, coveredTopics: 2, coveragePct: 50, trackStatus: 'on_track', sectionName: null });
    expect(v.lastCoveredAt).toEqual(d('2026-11-20'));
    expect(v.units[0]).toMatchObject({ totalTopics: 3, coveredTopics: 2 });
    expect(v.units[1]).toMatchObject({ totalTopics: 1, coveredTopics: 0 });
    expect(v.units[0].topics[1].subTopics[1]).toEqual({ subTopicNo: 2, subTopicName: '21-50', isCovered: false, coveredDate: null });
  });
  it('leaves out teacher-only fields', () => {
    const t = (syllabusCoverageView(base) as any).units[0].topics[0];
    expect(t.notes).toBeUndefined();
    expect(t.coveredBy).toBeUndefined();
  });
  it('keeps the school\'s "behind" judgement but never shows a status that contradicts the percentage', () => {
    expect(syllabusCoverageView({ ...base, trackStatus: 'behind' }).trackStatus).toBe('behind');
    expect(syllabusCoverageView({ ...base, units: [] , trackStatus: 'on_track' })).toMatchObject({ coveragePct: 0, trackStatus: 'not_started' });
    const done = { ...base, units: [{ unitNo: 1, unitName: 'U', topics: [{ topicNo: 1, topicName: 'T', isCovered: true }] }], trackStatus: 'behind' };
    expect(syllabusCoverageView(done)).toMatchObject({ coveragePct: 100, trackStatus: 'completed' });
  });
  it('a syllabus with topics but no lessons is still shown (unlike My courses)', () => {
    expect(syllabusCoverageView(base).units).toHaveLength(2);
  });
});
