import { ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { Types } from 'mongoose';
import { AuthService, normalizeStudentUsername } from '../modules/auth/auth.service';
import { StudentLoginsService, studentPassword } from './student-logins.service';
import { StudentPortalController } from './student-portal.controller';
import { GuardianRefreshInterceptor } from '../parent-portal/guardian-refresh.interceptor';
import { ParentAccessControlService } from '../parent-access-control/parent-access-control.service';
import { ROLES_KEY } from '../auth/decorators';

const GOOD = bcrypt.hashSync('Mango4821', 4);
const TENANT = new Types.ObjectId();
const STUDENT = new Types.ObjectId();

describe('normalizeStudentUsername', () => {
  it('treats different spellings of the same GR number as one login', () => {
    expect(normalizeStudentUsername('GR-0012')).toBe('gr0012');
    expect(normalizeStudentUsername(' gr 0012 ')).toBe('gr0012');
    expect(normalizeStudentUsername(null)).toBe('');
  });
});

describe('AuthService.loginStudent', () => {
  function svc(opts: { status?: string; userActive?: boolean } = {}) {
    const s: any = Object.create(AuthService.prototype);
    const user = { _id: 'u1', tenantId: TENANT, username: 'gr0012', primaryRole: 'student', isActive: opts.userActive ?? true, passwordHash: GOOD, linkedStudentId: STUDENT };
    s.tenantModel = { findOne: jest.fn((f: any) => ({ lean: async () => (f.slug === 'deenway' ? { _id: TENANT, slug: 'deenway' } : null) })) };
    s.userModel = {
      findOne: jest.fn((f: any) => ({ lean: async () => (String(f.tenantId) === String(TENANT) && f.username === user.username && f.primaryRole === 'student' && f.isActive === true && user.isActive ? user : null) })),
      db: { collection: () => ({ findOne: async () => ({ status: opts.status ?? 'active' }) }) },
    };
    s.issueLoginSession = jest.fn(async (u: any, slug: string) => ({ accessToken: 't', user: { id: u._id }, slug }));
    return s;
  }

  it('signs a student in with school code + GR number typed any way', async () => {
    const s = svc();
    await expect(s.loginStudent('Deenway', 'GR 0012', 'Mango4821')).resolves.toMatchObject({ accessToken: 't', slug: 'deenway' });
    expect(s.issueLoginSession).toHaveBeenCalledTimes(1);
  });

  it('gives one generic error for a wrong school, ID or password', async () => {
    for (const args of [['other', 'GR-0012', 'Mango4821'], ['deenway', 'GR-0099', 'Mango4821'], ['deenway', 'GR-0012', 'wrong-pass']]) {
      await expect(svc().loginStudent(...args)).rejects.toThrow('Invalid school code, Student ID or password');
    }
  });

  it('refuses a disabled login and a student who has left', async () => {
    await expect(svc({ userActive: false }).loginStudent('deenway', 'GR-0012', 'Mango4821')).rejects.toThrow(UnauthorizedException);
    await expect(svc({ status: 'graduated' }).loginStudent('deenway', 'GR-0012', 'Mango4821')).rejects.toThrow(/no longer active/);
  });
});

// ── Staff: creating and managing logins ─────────────────────────────────────
function loginsSvc(students: any[], users: any[] = [], tenantSlug = 'deenway') {
  const match = (doc: any, f: any) => Object.entries(f).every(([k, v]: [string, any]) => {
    const d = doc[k];
    if (v && typeof v === 'object' && '$in' in v) return v.$in.some((x: any) => String(x) === String(d));
    if (v instanceof RegExp) return v.test(String(d ?? ''));
    return String(d) === String(v);
  });
  const userModel: any = {
    docs: users,
    find: jest.fn((f: any) => ({ lean: async () => users.filter((u) => match(u, f)) })),
    findOne: jest.fn(async (f: any) => { const u = users.find((x) => match(x, f)); return u ? Object.assign(u, { save: jest.fn(async () => u) }) : null; }),
    exists: jest.fn(async (f: any) => users.some((u) => match(u, f))),
    create: jest.fn(async (d: any) => { users.push(d); return d; }),
  };
  const studentModel: any = {
    find: jest.fn((f: any) => ({ lean: async () => students.filter((s) => match(s, f)) })),
    findOne: jest.fn((f: any) => ({ lean: async () => students.find((s) => match(s, f)) ?? null })),
  };
  const tenantModel: any = { findById: jest.fn(() => ({ lean: async () => ({ slug: tenantSlug }) })) };
  return { svc: new StudentLoginsService(studentModel, userModel, tenantModel), users };
}
const ctx = (user: any = { role: 'institution_owner' }) => ({ schoolSlug: 's', tenantId: String(TENANT), user });
const st = (over: any) => ({ _id: new Types.ObjectId(), schoolSlug: 's', firstName: 'Ayesha', lastName: 'Khan', currentGrade: 'Grade 6', currentSection: 'A', currentRollNumber: '3', status: 'active', ...over });

describe('StudentLoginsService', () => {
  it('creates logins on the GR number, falling back when two students clash, and returns one-time slips', async () => {
    const a = st({ grNo: 'GR-0012', studentId: 'STU-2024-1111' });
    const b = st({ firstName: 'Bilal', grNo: 'gr 0012', studentId: 'STU-2024-2222' }); // same GR typed differently
    const c = st({ firstName: 'Hina', grNo: '', admissionNumber: 'ADM-7', studentId: 'STU-2024-3333' });
    const { svc, users } = loginsSvc([a, b, c]);
    const res = await svc.create(ctx(), [a, b, c].map((x) => String(x._id)));
    expect(res.created).toBe(3);
    expect(res.slips.map((x) => [x.name, x.loginId, x.schoolCode])).toEqual([
      ['Ayesha Khan', 'GR-0012', 'deenway'], ['Bilal Khan', 'stu20242222', 'deenway'], ['Hina Khan', 'ADM-7', 'deenway'],
    ]);
    expect(res.slips[0].password).toMatch(/^[A-Z][a-z]+\d{4}$/);
    expect(users[0]).toMatchObject({ username: 'gr0012', primaryRole: 'student', linkedStudentId: a._id, isActive: true, email: `student-${a._id}@students.eldermin.invalid` });
    expect(await bcrypt.compare(res.slips[0].password, users[0].passwordHash)).toBe(true);
  });

  it('skips students who already have a login or have left', async () => {
    const a = st({ grNo: '1' }), b = st({ grNo: '2', status: 'graduated' });
    const { svc } = loginsSvc([a, b], [{ tenantId: TENANT, primaryRole: 'student', linkedStudentId: a._id, username: '1' }]);
    const res = await svc.create(ctx(), [String(a._id), String(b._id), String(new Types.ObjectId())]);
    expect(res.created).toBe(0);
    expect(res.skipped.map((x) => x.reason).sort()).toEqual(['Already has a login', 'Student is graduated', 'Student not found']);
  });

  it('only manages students on a campus-level user\'s own campus', async () => {
    const mine = st({ grNo: '1', campusId: 'c1' }), other = st({ grNo: '2', campusId: 'c2' });
    const { svc } = loginsSvc([mine, other]);
    const res = await svc.create(ctx({ role: 'admin', campusId: 'c1' }), [String(mine._id), String(other._id)]);
    expect(res.slips.map((x) => x.studentId)).toEqual([String(mine._id)]);
    await expect(svc.resetPassword(ctx({ role: 'admin', campusId: 'c1' }), String(other._id))).rejects.toThrow(NotFoundException);
  });

  it('resets a password (ending sessions) and disables / enables a login', async () => {
    const a = st({ grNo: 'GR-5' });
    const user: any = { tenantId: TENANT, primaryRole: 'student', linkedStudentId: a._id, username: 'gr5', isActive: true, tokenVersion: 2, passwordHash: 'old' };
    const { svc } = loginsSvc([a], [user]);
    const slip = await svc.resetPassword(ctx(), String(a._id));
    expect(slip.loginId).toBe('GR-5');
    expect(user.tokenVersion).toBe(3);
    expect(await bcrypt.compare(slip.password, user.passwordHash)).toBe(true);
    await svc.setActive(ctx(), String(a._id), false);
    expect(user).toMatchObject({ isActive: false, tokenVersion: 4 });
    await svc.setActive(ctx(), String(a._id), true);
    expect(user.isActive).toBe(true);
  });

  it('lists a class with each student\'s login status', async () => {
    const a = st({ grNo: '1', currentRollNumber: '2' }), b = st({ firstName: 'Ali', grNo: '2', currentRollNumber: '1' });
    const { svc } = loginsSvc([a, b], [{ tenantId: TENANT, primaryRole: 'student', linkedStudentId: a._id, username: '1', isActive: true }]);
    const res = await svc.list(ctx(), { grade: 'grade 6' });
    expect(res.schoolCode).toBe('deenway');
    expect(res.students.map((x) => [x.name, x.login?.loginId ?? null])).toEqual([['Ali Khan', null], ['Ayesha Khan', '1']]);
  });

  it('makes passwords a student can type', () => {
    for (let i = 0; i < 50; i++) expect(studentPassword()).toMatch(/^[A-Z][a-z]+\d{4}$/);
  });
});

// ── Student side ─────────────────────────────────────────────────────────────
describe('StudentPortalController', () => {
  it('is for students only', () => {
    expect(Reflect.getMetadata(ROLES_KEY, StudentPortalController)).toEqual(['student']);
  });

  it('always uses the signed-in student\'s own record', async () => {
    const service: any = { getResults: jest.fn(async () => []), getHomework: jest.fn(async () => []) };
    const ctrl = new StudentPortalController(service, {} as any);
    const req = { user: { role: 'student', userId: 'u1', linkedStudentId: String(STUDENT), schoolSlug: 's', tenantId: 't' } };
    await ctrl.results(req);
    await ctrl.homework(req);
    expect(service.getResults).toHaveBeenCalledWith(String(STUDENT), req.user, 's');
    expect(service.getHomework).toHaveBeenCalledWith(String(STUDENT), req.user, 't', 's');
    expect(() => ctrl.results({ user: { role: 'student' } })).toThrow(ForbiddenException);
  });
});

describe('GuardianRefreshInterceptor for students', () => {
  const run = async (fresh: any, studentStatus = 'active', user: any = { role: 'student', userId: 'u1', tv: 0, linkedStudentId: 'stale' }) => {
    const userModel: any = {
      findById: () => ({ select: () => ({ lean: async () => fresh }) }),
      db: { collection: () => ({ findOne: async () => ({ status: studentStatus }) }) },
    };
    const i = new GuardianRefreshInterceptor(userModel);
    const req: any = { user };
    await i.intercept({ switchToHttp: () => ({ getRequest: () => req }) } as any, { handle: () => 'ok' } as any);
    return req.user;
  };
  it('refreshes the linked student and rejects disabled logins or students who left', async () => {
    expect((await run({ linkedStudentId: STUDENT, isActive: true, tokenVersion: 0 })).linkedStudentId).toBe(String(STUDENT));
    await expect(run({ linkedStudentId: STUDENT, isActive: false })).rejects.toThrow(UnauthorizedException);
    await expect(run({ linkedStudentId: STUDENT, isActive: true, tokenVersion: 0 }, 'transferred')).rejects.toThrow(/no longer active/);
  });
});

describe('ParentAccessControlService.checkFeature for students', () => {
  it('blocks a student from a feature suspended for any of their parents', async () => {
    const records = [{ schoolSlug: 's', studentId: STUDENT, features: { academic_progress_report: { suspended: true, reason: 'Fees pending' } } }];
    const model: any = { findOne: jest.fn((f: any) => ({ lean: async () => (f['features.academic_progress_report.suspended'] && String(f.studentId) === String(STUDENT) ? records[0] : null) })) };
    const svc = new ParentAccessControlService(model, {} as any, {} as any);
    const student = { role: 'student', userId: 'u1' } as any;
    await expect(svc.checkFeature('s', student, String(STUDENT), 'academic_progress_report')).resolves.toEqual({ suspended: true, reason: 'Fees pending' });
    await expect(svc.checkFeature('s', student, String(STUDENT), 'quiz')).resolves.toEqual({ suspended: false });
  });
});
