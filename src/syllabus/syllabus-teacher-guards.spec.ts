import 'reflect-metadata';
import { BadRequestException, ForbiddenException, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SyllabusService } from './syllabus.service';
import { SyllabusController } from './syllabus.controller';
import * as notify from '../common/utils/notify-guardians.util';
import { ROLES_OR_MODULE_KEY } from '../roles/decorators/roles-or-module-manage.decorator';
import { RolesOrModuleManageGuard } from '../roles/guards/roles-or-module-manage.guard';
import { CustomRolePolicyGuard, clearCustomRolePolicyCache } from '../roles/guards/custom-role-policy.guard';
import { STAFF_WRITE_ROLES } from '../auth/role-sets';

// ── 1. every syllabus write route carries the decorator ────────────────
const WRITE_HANDLERS = ['update', 'markTopic', 'markSubTopic', 'setBehindSchedule', 'addLesson', 'updateLesson', 'deleteLesson', 'setPublished', 'setEnrollmentMode', 'listEnrollments', 'enrollStudents', 'unenrollStudent'];
describe('syllabus write routes are guarded by @RolesOrModuleManage', () => {
  it.each(WRITE_HANDLERS)('%s requires staff-write roles or a custom role with academics manage (module-wide allowed)', (name) => {
    const meta = Reflect.getMetadata(ROLES_OR_MODULE_KEY, (SyllabusController.prototype as any)[name]);
    expect(meta).toMatchObject({ moduleKey: 'academics', level: 'manage', allowModuleWide: true });
    expect(meta.roles).toEqual(STAFF_WRITE_ROLES);
  });
});

// ── 2. a view-only custom role is rejected on every write; the rest pass ─
const view = (m: string) => ({ moduleKey: m, level: 'view' as const });
const manage = (m: string) => ({ moduleKey: m, level: 'manage' as const });
const VIEW_ONLY = [view('teaching'), view('students'), view('academics'), view('assessments'), view('behaviour')];
const WITH_WRITE = [manage('teaching'), view('students'), view('academics')];

function guards(user: any, role: any) {
  const userModel: any = { findById: jest.fn(() => ({ select: () => ({ lean: async () => user }) })) };
  const roleModel: any = { findById: jest.fn(() => ({ select: () => ({ lean: async () => role }) })) };
  return {
    policy: new CustomRolePolicyGuard(new Reflector(), roleModel, userModel),
    rolesOrModule: new RolesOrModuleManageGuard(new Reflector(), roleModel, userModel),
  };
}
const ctxFor = (handlerName: string, method: string, url: string, jwt: any): any => ({
  getHandler: () => (SyllabusController.prototype as any)[handlerName],
  getClass: () => SyllabusController,
  switchToHttp: () => ({ getRequest: () => ({ method, originalUrl: url, user: jwt }) }),
});
const teacherJwt = { userId: 'u1', role: 'teacher', tenantId: 't', schoolSlug: 's' };
const adminJwt = { userId: 'u2', role: 'admin', tenantId: 't', schoolSlug: 's' };
/** the two global guards in the order a request meets them */
async function run(g: ReturnType<typeof guards>, handler: string, method: string, url: string, jwt: any) {
  const c = ctxFor(handler, method, url, jwt);
  await g.rolesOrModule.canActivate(c);
  await g.policy.canActivate(c);
  return true;
}
const WRITES: Array<[string, string, string]> = [
  ['markTopic', 'PATCH', '/api/v1/syllabus/abc/mark-topic'],
  ['markSubTopic', 'PATCH', '/api/v1/syllabus/abc/mark-sub-topic'],
  ['setBehindSchedule', 'PATCH', '/api/v1/syllabus/abc/behind-schedule'],
  ['addLesson', 'POST', '/api/v1/syllabus/abc/lessons'],
  ['updateLesson', 'PATCH', '/api/v1/syllabus/abc/lessons'],
  ['deleteLesson', 'DELETE', '/api/v1/syllabus/abc/lessons'],
  ['setPublished', 'PATCH', '/api/v1/syllabus/abc/publish'],
  ['setEnrollmentMode', 'PATCH', '/api/v1/syllabus/abc/enrollment-mode'],
  ['enrollStudents', 'POST', '/api/v1/syllabus/abc/enrollments'],
  ['unenrollStudent', 'DELETE', '/api/v1/syllabus/abc/enrollments/s1'],
  ['update', 'PUT', '/api/v1/syllabus/abc'],
];
describe('syllabus writes with a custom role (CUSTOM_ROLE_GUARD_MODE left at its default: log)', () => {
  beforeEach(() => { clearCustomRolePolicyCache(); delete process.env.CUSTOM_ROLE_GUARD_MODE; jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined); });
  afterEach(() => jest.restoreAllMocks());

  it.each(WRITES)('view-only custom role: %s %s %s -> 403', async (h, m, u) => {
    await expect(run(guards({ customRoleId: 'r' }, { moduleAccess: VIEW_ONLY }), h, m, u, teacherJwt)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it.each(WRITES)('custom role with manage: %s %s -> allowed', async (h, m, u) => {
    await expect(run(guards({ customRoleId: 'r' }, { moduleAccess: WITH_WRITE }), h, m, u, teacherJwt)).resolves.toBe(true);
  });
  it.each(WRITES)('teacher WITHOUT a custom role (base write access): %s %s -> allowed', async (h, m, u) => {
    await expect(run(guards({ customRoleId: null }, null), h, m, u, teacherJwt)).resolves.toBe(true);
  });
  it.each(WRITES)('admin without a custom role: %s %s -> allowed', async (h, m, u) => {
    await expect(run(guards({ customRoleId: null }, null), h, m, u, adminJwt)).resolves.toBe(true);
  });
  it('a dangling custom role (deleted) and a DB failure both fail closed on a write', async () => {
    await expect(run(guards({ customRoleId: 'gone' }, null), 'markTopic', 'PATCH', '/api/v1/syllabus/abc/mark-topic', teacherJwt)).rejects.toBeInstanceOf(ForbiddenException);
    clearCustomRolePolicyCache();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const userModel: any = { findById: () => { throw new Error('db down'); } };
    const g = new CustomRolePolicyGuard(new Reflector(), {} as any, userModel);
    await expect(g.canActivate(ctxFor('markTopic', 'PATCH', '/api/v1/syllabus/abc/mark-topic', teacherJwt))).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('reads stay governed by the global mode: a view-only role can still read, and the forum keeps the global mode', async () => {
    const g = guards({ customRoleId: 'r' }, { moduleAccess: VIEW_ONLY });
    await expect(g.policy.canActivate(ctxFor('findAll', 'GET', '/api/v1/syllabus', teacherJwt))).resolves.toBe(true);
    await expect(g.policy.canActivate(ctxFor('createForumThread', 'POST', '/api/v1/syllabus/abc/forum/threads', teacherJwt))).resolves.toBe(true); // log mode: would-deny is only logged
  });
});

// ── 3. parents are notified once, ever ─────────────────────────────────
/** A tiny stateful Mongo stand-in: one syllabus document, the publish update, the notified-flag claim. */
function stateful(initial: any) {
  const doc: any = { ...initial };
  const Model: any = {
    findOne: () => ({ select: () => ({ lean: async () => ({ ...doc }) }) }),
    findOneAndUpdate: jest.fn(async (filter: any, update: any, opts: any) => {
      if (filter.parentsNotifiedAt && filter.parentsNotifiedAt.$exists === false && doc.parentsNotifiedAt) return null; // claim lost
      const before = { ...doc };
      for (const [k, v] of Object.entries(update.$set || {})) { if (v === undefined) delete doc[k]; else doc[k] = v; }
      return opts?.new === false ? before : { ...doc };
    }),
    updateOne: jest.fn(async (filter: any, update: any) => {
      if (filter.parentsNotifiedAt && filter.parentsNotifiedAt.$exists === false && doc.parentsNotifiedAt) return { modifiedCount: 0 };
      Object.assign(doc, update.$set); return { modifiedCount: 1 };
    }),
    db: { collection: () => ({ findOne: async () => ({ slug: 'demo' }) }) },
  };
  const svc: any = Object.create(SyllabusService.prototype);
  svc.syllabusModel = Model;
  svc.studentModel = { find: () => ({ select: () => ({ lean: async () => [{ _id: '64b000000000000000000001' }] }) }) };
  svc.enrollmentModel = { find: () => ({ distinct: async () => [] }) };
  return { svc: svc as SyllabusService, doc, Model };
}
const admin = { role: 'admin', userId: 'U1', tenantId: 't' } as any;
const base = { _id: 's1', tenantId: '64b0000000000000000000aa', subjectName: 'Math', gradeLevel: 'Grade 5', sectionName: 'A', publishedToStudents: false };

describe('syllabus parent notification is sent only on the FIRST publish ever', () => {
  afterEach(() => jest.restoreAllMocks());
  it('publish -> unpublish -> republish -> unpublish -> republish notifies exactly once', async () => {
    const spy = jest.spyOn(notify, 'notifyGuardiansOfStudents').mockResolvedValue(1);
    const { svc, doc } = stateful(base);
    await svc.setPublished('t', 's1', true, 'Admin', admin);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(doc.parentsNotifiedAt).toBeInstanceOf(Date);
    await svc.setPublished('t', 's1', false, 'Admin', admin);
    await svc.setPublished('t', 's1', true, 'Admin', admin);
    await svc.setPublished('t', 's1', false, 'Admin', admin);
    await svc.setPublished('t', 's1', true, 'Admin', admin);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(doc.publishedToStudents).toBe(true);
  });
  it('a plain re-publish click while published does not notify', async () => {
    const spy = jest.spyOn(notify, 'notifyGuardiansOfStudents').mockResolvedValue(1);
    const { svc } = stateful(base);
    await svc.setPublished('t', 's1', true, 'Admin', admin);
    await svc.setPublished('t', 's1', true, 'Admin', admin);
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it('a syllabus published before the flag existed (already notified) is not notified again after unpublish + republish', async () => {
    const spy = jest.spyOn(notify, 'notifyGuardiansOfStudents').mockResolvedValue(1);
    const { svc, doc } = stateful({ ...base, publishedToStudents: true, publishedAt: new Date() });
    await svc.setPublished('t', 's1', false, 'Admin', admin);
    expect(doc.parentsNotifiedAt).toBeInstanceOf(Date);
    await svc.setPublished('t', 's1', true, 'Admin', admin);
    expect(spy).not.toHaveBeenCalled();
  });
  it('two concurrent first publishes cannot both notify (the flag is claimed atomically)', async () => {
    const spy = jest.spyOn(notify, 'notifyGuardiansOfStudents').mockResolvedValue(1);
    const { svc, doc } = stateful(base);
    // both reads see "not published / not notified", then race for the claim
    const first = svc.setPublished('t', 's1', true, 'Admin', admin);
    doc.publishedToStudents = false; // second request read the old state
    const second = svc.setPublished('t', 's1', true, 'Admin', admin);
    await Promise.all([first, second]);
    expect(spy).toHaveBeenCalledTimes(1);
  });
  it('a notification failure never fails the publish, and the publish still sticks', async () => {
    jest.spyOn(notify, 'notifyGuardiansOfStudents').mockRejectedValue(new Error('db down'));
    const { svc, doc } = stateful(base);
    const out: any = await svc.setPublished('t', 's1', true, 'Admin', admin);
    expect(out.publishedToStudents).toBe(true);
    expect(doc.publishedToStudents).toBe(true);
  });
  it('a failure of the flag write itself never fails the publish either', async () => {
    const { svc, Model } = stateful(base) as any;
    const orig = Model.findOneAndUpdate.getMockImplementation();
    Model.findOneAndUpdate.mockImplementation(async (f: any, u: any, o: any) => { if (f.parentsNotifiedAt) throw new Error('boom'); return orig(f, u, o); });
    await expect(svc.setPublished('t', 's1', true, 'Admin', admin)).resolves.toMatchObject({ publishedToStudents: true });
  });
});

// ── 4. mark-topic on a topic that has sub-topics ───────────────────────
describe('mark-topic on a topic with sub-topics', () => {
  function withUnits(units: any[]) {
    const doc: any = { _id: 's1', tenantId: 't', teacherId: undefined, units, markModified: jest.fn(), save: jest.fn(async () => doc) };
    const svc: any = Object.create(SyllabusService.prototype);
    svc.syllabusModel = { findOne: async () => doc };
    svc.saveSyllabus = jest.fn(async () => doc);
    return { svc: svc as SyllabusService, doc };
  }
  const dto = { unitNo: 1, topicNo: 1, isCovered: true } as any;
  it('is a 400 with a readable message and changes nothing', async () => {
    const { svc, doc } = withUnits([{ unitNo: 1, topics: [{ topicNo: 1, topicName: 'Habitats', isCovered: false, subTopics: [{ subTopicNo: 1, isCovered: false }] }] }]);
    await expect(svc.markTopic('t', 's1', dto, admin)).rejects.toThrow(new BadRequestException('This topic has sub-topics, so its coverage comes from them. Mark the sub-topics instead.'));
    expect(doc.units[0].topics[0].isCovered).toBe(false);
    expect((svc as any).saveSyllabus).not.toHaveBeenCalled();
  });
  it('a topic without sub-topics (missing or empty array) still marks fine', async () => {
    const { svc, doc } = withUnits([{ unitNo: 1, topics: [{ topicNo: 1, topicName: 'Plants', isCovered: false, subTopics: [] }, { topicNo: 2, topicName: 'Animals' }] }]);
    await svc.markTopic('t', 's1', dto, admin);
    expect(doc.units[0].topics[0].isCovered).toBe(true);
    await svc.markTopic('t', 's1', { ...dto, topicNo: 2 }, admin);
    expect(doc.units[0].topics[1].isCovered).toBe(true);
  });
});
