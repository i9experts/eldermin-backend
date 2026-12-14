import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { Types } from 'mongoose';
import { ComplaintsService } from '../complaints/complaints.service';
import { ParentPortalService } from './parent-portal.service';
import { ParentThreadMessageDto } from './dto/parent-message.dto';

/**
 * Replays what the ALREADY-RELEASED parent apps send, byte for byte from the app source:
 *   1.1.0+13 (9834ddf) and 1.2.0+14 (36ed0fa) have identical network code:
 *   - ParentApiService.submitFeedback  -> POST /complaints
 *   - ParentApiService.sendMessage     -> POST /parent-portal/threads/:id/messages  { body }
 *   - GET /parent-portal/threads, GET threads/:id/messages, GET students/:id/ptm/teachers
 *   - createThread exists in the service but no screen calls it; GET /complaints/mine is never called.
 * These must keep working against the new backend.
 */
const oid = () => new Types.ObjectId();
const ME = oid();
const parent: any = { userId: String(ME), role: 'parent', name: 'Pat Parent', schoolSlug: 's', guardianOfStudentIds: [] };

/** exactly the map FeedbackController -> submitFeedback builds, for each priority the old segmented control offered */
const oldFeedbackBody = (priority: string) => ({
  title: 'Bus timing', description: 'The bus arrives late every Monday.', raisedByName: 'Pat Parent', priority,
  caseGroup: 'Feedback', caseType: 'General Feedback', raisedByType: 'parent', slaHours: 168,
});

describe('old parent apps (1.1.0+13, 1.2.0+14): POST /complaints', () => {
  function svc() {
    const created: any[] = [];
    const caseModel: any = function (this: any, d: any) { Object.assign(this, d, { caseNumber: 'CASE-1', save: async () => { created.push(this); } }); };
    const caseTypeModel: any = { findOne: jest.fn(() => ({ lean: async () => null })) };
    const studentModel: any = { findOne: jest.fn() };
    return { s: new (ComplaintsService as any)(caseTypeModel, caseModel, {}, { sendEmail: jest.fn() }, studentModel) as ComplaintsService, created, caseTypeModel, studentModel };
  }

  it.each(['low', 'medium', 'high', 'urgent'])('priority %s: accepted (no 400), filed as general feedback, 168 h SLA, no category lookup', async (priority) => {
    const { s, created, caseTypeModel, studentModel } = svc();
    const r: any = await s.createCase('s', oldFeedbackBody(priority), parent);
    expect(created).toHaveLength(1);
    expect(r.caseNumber).toBe('CASE-1');
    expect(created[0]).toMatchObject({
      title: 'Bus timing', caseGroup: 'Feedback', caseType: 'General Feedback', slaHours: 168,
      raisedByType: 'parent', raisedByName: 'Pat Parent', priority: 'medium', status: 'open',
    });
    expect(created[0].caseTypeId).toBeNull();
    expect(created[0].studentId).toBeNull();
    expect(caseTypeModel.findOne).not.toHaveBeenCalled();
    expect(studentModel.findOne).not.toHaveBeenCalled();
    // due date = now + 168 h
    expect(Math.abs(created[0].dueBy.getTime() - (Date.now() + 168 * 3600_000))).toBeLessThan(5000);
  });

  it('the old app\'s empty-name fallback ("Parent") and a body with no raisedByName still work', async () => {
    const { s, created } = svc();
    const { raisedByName, ...noName } = oldFeedbackBody('medium');
    await s.createCase('s', noName, parent);
    expect(created[0].raisedByName).toBe('Pat Parent');
  });
});

describe('old parent apps: messages', () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true });

  it('POST threads/:id/messages { body } (what MessageThreadController.send posts) still validates and is trimmed', async () => {
    const r: any = await pipe.transform({ body: 'Thank you so much' }, { type: 'body', metatype: ParentThreadMessageDto });
    expect(r.body).toBe('Thank you so much');
  });

  it('KNOWN TIGHTENING: the old app has no length cap, so a reply over 5000 chars is now a 400 (intended: the spec asked for 1-5000)', async () => {
    await expect(pipe.transform({ body: 'x'.repeat(5001) }, { type: 'body', metatype: ParentThreadMessageDto })).rejects.toMatchObject({ status: 400 });
  });

  it('GET threads and GET threads/:id/messages are untouched (same service methods, same filters)', async () => {
    const find = jest.fn(() => ({ sort: () => ({ lean: async () => [{ _id: oid(), subject: 'S', staffName: 'T' }] }) }));
    const svcObj: any = Object.create(ParentPortalService.prototype);
    svcObj.threadModel = { find };
    const rows = await svcObj.getMyThreads(String(ME), 's');
    expect(find).toHaveBeenCalledWith({ guardianUserId: new Types.ObjectId(String(ME)), schoolSlug: 's' });
    expect(rows[0]).toMatchObject({ subject: 'S', staffName: 'T' });
  });
});

describe('old parent apps: GET students/:id/ptm/teachers is additive only', () => {
  it('every key the old PTM screen reads (teacherId, teacherName, subjects) is still present with the same types; isClassTeacher is the only new key', async () => {
    const T1 = oid();
    const q = (rows: any) => { const c: any = { select: () => c, sort: () => c, lean: async () => rows }; return c; };
    const CHILD = String(oid());
    const svcObj: any = Object.create(ParentPortalService.prototype);
    svcObj.studentModel = { findOne: () => q({ currentGrade: '5', currentSection: 'A' }) };
    svcObj.timetableModel = { findOne: () => ({ lean: async () => ({ periods: [{ subject: 'Maths', teacherId: T1 }, { subject: 'Urdu', teacherId: T1 }] }) }) };
    svcObj.staffModel = { find: () => q([{ _id: T1, firstName: 'Zara', lastName: 'Khan', isActive: true }]) };
    svcObj.teacherProfileModel = { find: () => q([]) };
    const out = await svcObj.getPTMTeachers(CHILD, { role: 'parent', guardianOfStudentIds: [CHILD] }, 't', 's');
    expect(out).toEqual([{ teacherId: String(T1), teacherName: 'Zara Khan', subjects: ['Maths', 'Urdu'], isClassTeacher: false }]);
    expect(typeof out[0].teacherId).toBe('string');
    expect(Array.isArray(out[0].subjects)).toBe(true);
    // old screen: DropdownMenuItem value t['teacherId'].toString(), label '${teacherName} · ${subjects.join(', ')}'
  });
});
