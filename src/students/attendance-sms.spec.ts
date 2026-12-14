import { Types } from 'mongoose';
import { StudentsService } from './students.service';

// Absent/late attendance hands the right guardian phone and school name
// to SmsService (which applies the per-school opt-in and de-duplication).
describe('StudentsService attendance SMS wiring', () => {
  const a = new Types.ObjectId().toHexString();
  const b = new Types.ObjectId().toHexString();

  function build() {
    const svc: any = Object.create(StudentsService.prototype);
    svc.studentModel = {
      find: jest.fn(() => ({
        select: () => ({
          lean: async () => [
            { _id: new Types.ObjectId(a), firstName: 'Ali', lastName: 'Khan', guardians: [{ phone: '0311', isPrimary: false }, { phone: '0300 1234567', isPrimary: true }] },
            { _id: new Types.ObjectId(b), firstName: 'Sara', lastName: 'Ahmed', guardians: 'corrupt' },
          ],
        }),
      })),
    };
    svc.schoolModel = { findOne: () => ({ select: () => ({ lean: async () => ({ name: 'Deenway School' }) }) }) };
    svc.smsService = { sendAttendanceAlerts: jest.fn(async () => undefined) };
    return svc;
  }

  it('sends the primary guardian phone and school name for absent/late students only', async () => {
    const svc = build();
    const date = new Date('2026-11-30');
    await svc.sendAttendanceSms('s', [
      { studentId: a, status: 'absent', date },
      { studentId: b, status: 'late', date },
      { studentId: a, status: 'present', date },
    ]);
    expect(svc.smsService.sendAttendanceAlerts).toHaveBeenCalledWith('s', 'Deenway School', [
      { studentId: a, studentName: 'Ali Khan', phone: '0300 1234567', status: 'absent', date },
      { studentId: b, studentName: 'Sara Ahmed', phone: undefined, status: 'late', date },
    ]);
  });

  it('does nothing when no one is absent or late', async () => {
    const svc = build();
    await svc.sendAttendanceSms('s', [{ studentId: a, status: 'present', date: new Date() }]);
    expect(svc.studentModel.find).not.toHaveBeenCalled();
    expect(svc.smsService.sendAttendanceAlerts).not.toHaveBeenCalled();
  });
});
