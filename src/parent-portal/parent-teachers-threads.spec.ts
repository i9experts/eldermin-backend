import 'reflect-metadata';
import { ForbiddenException, ValidationPipe } from '@nestjs/common';
import { Types } from 'mongoose';
import { ParentPortalService } from './parent-portal.service';
import { ParentPortalController } from './parent-portal.controller';
import { CreateParentThreadDto, ParentThreadMessageDto } from './dto/parent-message.dto';

const oid = () => new Types.ObjectId();
const q = (rows: any) => { const c: any = { select: () => c, sort: () => c, lean: async () => rows }; return c; };
const T1 = oid(), T2 = oid(), PROF2 = oid(), CT = oid(), INACTIVE = oid(), STRANGER = oid();
const CHILD = oid();

/** Fixture: timetable has T1 (staff id), PROF2 (a TeacherProfile id -> staff T2), INACTIVE (inactive staff) and a dangling id; class teacher is CT. */
function build() {
  const staffRows: any[] = [
    { _id: T1, firstName: 'Zara', lastName: 'Khan', userId: oid(), isActive: true },
    { _id: T2, firstName: 'Ali', lastName: 'Raza', userId: oid(), isActive: true },
    { _id: CT, firstName: 'Mona', lastName: 'Class', userId: oid(), isActive: true },
    { _id: INACTIVE, firstName: 'Gone', lastName: 'Away', userId: null, isActive: false },
    { _id: STRANGER, firstName: 'Not', lastName: 'Teacher', userId: oid(), isActive: true },
  ];
  const profiles: any[] = [{ _id: PROF2, staffId: T2 }, { _id: oid(), staffId: CT, isClassTeacher: true }];
  const dangling = oid();
  const timetable = { periods: [
    { subject: 'Maths', teacherId: T1, teacherName: 'Z' },
    { subject: 'Urdu', teacherId: PROF2 },
    { subject: 'Science', teacherId: T2 },
    { subject: 'Art', teacherId: INACTIVE },
    { subject: 'PE', splitGroups: [{ teacherId: dangling }, { teacherId: T1 }] },
  ] };
  const svc: any = Object.create(ParentPortalService.prototype);
  svc.studentModel = { findOne: jest.fn(() => q({ firstName: 'Kid', lastName: 'One', currentGrade: 'Grade 3', currentSection: 'A' })) };
  svc.timetableModel = { findOne: jest.fn(() => ({ lean: async () => timetable })) };
  svc.staffModel = { find: jest.fn((f: any) => q(staffRows.filter((r) => (f._id.$in as any[]).map(String).includes(String(r._id))))) };
  svc.teacherProfileModel = { find: jest.fn((f: any) => {
    if (f.isClassTeacher) return q(profiles.filter((p) => p.isClassTeacher));
    return q(profiles.filter((p) => (f._id.$in as any[]).map(String).includes(String(p._id))));
  }) };
  const created: any = { thread: [], message: [], notif: [] };
  svc.threadModel = { create: jest.fn(async (d: any) => { const t = { _id: oid(), ...d }; created.thread.push(t); return t; }) };
  svc.messageModel = { create: jest.fn(async (d: any) => { created.message.push(d); return d; }) };
  svc.notificationModel = { create: jest.fn(async (d: any) => { created.notif.push(d); }) };
  svc.staffModel.findById = jest.fn((id: any) => q(staffRows.find((r) => String(r._id) === String(id))));
  return { svc, created };
}
const parent: any = { userId: String(oid()), role: 'parent', guardianOfStudentIds: [String(CHILD)] };

describe('getTeachersForStudent', () => {
  it('normalises TeacherProfile ids to Staff, dedupes, drops inactive/dangling, adds the class teacher, sorts class teacher first then name', async () => {
    const { svc } = build();
    const r = await svc.getTeachersForStudent(String(CHILD), 't', 's');
    expect(r.map((x: any) => x.teacherId)).toEqual([String(CT), String(T2), String(T1)]);
    expect(r[0]).toEqual({ teacherId: String(CT), teacherName: 'Mona Class', subjects: [], isClassTeacher: true });
    expect(r.find((x: any) => x.teacherId === String(T2))).toMatchObject({ subjects: ['Urdu', 'Science'], isClassTeacher: false });
    expect(r.find((x: any) => x.teacherId === String(T1)).subjects.sort()).toEqual(['Maths', 'PE']);
    expect(r.map((x: any) => x.teacherId)).not.toContain(String(INACTIVE));
  });
  it('a class with no timetable still lists its class teacher; getPTMTeachers uses the same list', async () => {
    const { svc } = build();
    svc.timetableModel.findOne = jest.fn(() => ({ lean: async () => null }));
    const r = await svc.getPTMTeachers(String(CHILD), parent, 't', 's');
    expect(r.map((x: any) => x.teacherId)).toEqual([String(CT)]);
  });
  it('messageable-teachers enforces guardian access', async () => {
    const { svc } = build();
    await expect(svc.getMessageableTeachers(String(oid()), parent, 't', 's')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('createThread', () => {
  it('happy path: DB-derived names, thread + first message created, staff notified', async () => {
    const { svc, created } = build();
    const t = await svc.createThread(parent.userId, 'Pat', 's', parent, { studentId: String(CHILD), staffId: String(T1), subject: 'Hi', firstMessage: 'Hello teacher' }, 't');
    expect(created.thread[0]).toMatchObject({ staffName: 'Zara Khan', studentName: 'Kid One', subject: 'Hi', staffHasUnread: true, schoolSlug: 's' });
    expect(created.message[0]).toMatchObject({ senderRole: 'guardian', body: 'Hello teacher' });
    expect(created.notif[0]).toMatchObject({ type: 'message', relatedEntityId: String(t._id) });
  });
  it("another family's child -> 403 and nothing created", async () => {
    const { svc, created } = build();
    await expect(svc.createThread(parent.userId, 'Pat', 's', parent, { studentId: String(oid()), staffId: String(T1), subject: 'x', firstMessage: 'y' }, 't')).rejects.toBeInstanceOf(ForbiddenException);
    expect(created.thread).toHaveLength(0);
  });
  it("staff who is not the child's teacher -> 403 with the agreed message; inactive teacher too", async () => {
    const { svc, created } = build();
    for (const staffId of [STRANGER, INACTIVE]) {
      await expect(svc.createThread(parent.userId, 'Pat', 's', parent, { studentId: String(CHILD), staffId: String(staffId), subject: 'x', firstMessage: 'y' }, 't'))
        .rejects.toThrow("You can only message your child's teachers.");
    }
    expect(created.thread).toHaveLength(0);
  });
});

describe('thread DTO validation (global ValidationPipe: transform + whitelist)', () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });
  const run = (type: any, value: any) => pipe.transform(value, { type: 'body', metatype: type });
  const ok = { studentId: String(oid()), staffId: String(oid()), subject: ' Hello ', firstMessage: ' Body ' };
  it('accepts and trims; drops client staffName/studentName', async () => {
    const r: any = await run(CreateParentThreadDto, { ...ok, staffName: 'Forged', studentName: 'Forged' });
    expect(r).toMatchObject({ subject: 'Hello', firstMessage: 'Body' });
    expect(r.staffName).toBeUndefined(); expect(r.studentName).toBeUndefined();
  });
  it.each([
    ['missing firstMessage', { ...ok, firstMessage: undefined }], ['blank subject', { ...ok, subject: '   ' }],
    ['missing studentId', { ...ok, studentId: undefined }], ['bad staffId', { ...ok, staffId: 'x' }],
    ['subject > 200', { ...ok, subject: 'a'.repeat(201) }], ['message > 5000', { ...ok, firstMessage: 'a'.repeat(5001) }],
  ])('400 on %s', async (_n, body) => { await expect(run(CreateParentThreadDto, body)).rejects.toMatchObject({ status: 400 }); });
  it('sendMessage body: trimmed 1-5000, blank/missing/too long is 400', async () => {
    expect(((await run(ParentThreadMessageDto, { body: ' hi ' })) as any).body).toBe('hi');
    for (const b of [{}, { body: '  ' }, { body: 'a'.repeat(5001) }]) await expect(run(ParentThreadMessageDto, b)).rejects.toMatchObject({ status: 400 });
  });
  it('controller binds the DTOs', () => {
    const types = (m: string) => Reflect.getMetadata('design:paramtypes', ParentPortalController.prototype, m);
    expect(types('createThread')[0]).toBe(CreateParentThreadDto);
    expect(types('sendMessage')[1]).toBe(ParentThreadMessageDto);
  });
});
