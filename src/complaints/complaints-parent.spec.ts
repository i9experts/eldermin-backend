import 'reflect-metadata';
import { BadRequestException } from '@nestjs/common';
import { Types } from 'mongoose';
import { ComplaintsController } from './complaints.controller';
import { ComplaintsService } from './complaints.service';
import { ROLES_KEY, ALLOW_NON_STAFF_KEY } from '../auth/decorators';
import { UserRole } from '../auth/roles.enum';

const proto: any = ComplaintsController.prototype;
const oid = () => new Types.ObjectId();
const ME = oid(), CHILD = oid();
const parent: any = { userId: String(ME), role: 'parent', name: 'Pat', schoolSlug: 'a', guardianOfStudentIds: [String(CHILD)] };

describe('GET /complaints/mine/case-types', () => {
  it('is open to parent + student only and declared before mine/:id and :id', () => {
    expect(Reflect.getMetadata(ALLOW_NON_STAFF_KEY, proto.getMineCaseTypes)).toBe(true);
    expect([...Reflect.getMetadata(ROLES_KEY, proto.getMineCaseTypes)].sort()).toEqual([UserRole.PARENT, UserRole.STUDENT].sort());
    const names = Object.getOwnPropertyNames(proto);
    expect(names.indexOf('getMineCaseTypes')).toBeLessThan(names.indexOf('getMineById'));
    expect(names.indexOf('getMineCaseTypes')).toBeLessThan(names.indexOf('getById'));
    expect(Reflect.getMetadata('path', proto.getMineCaseTypes)).toBe('mine/case-types');
  });
  it('queries the caller\'s school, active only, and returns only _id/caseGroup/name/description', async () => {
    const id = oid();
    const find = jest.fn(() => { const c: any = { select: jest.fn(() => c), sort: () => c, lean: async () => [{ _id: id, caseGroup: 'Transport', name: 'Bus Delay', description: undefined, slaHours: 4, defaultAssigneeDesignation: 'X', escalationRules: [1] }] }; return c; });
    const s: any = new (ComplaintsService as any)({ find }, {}, {}, {}, {});
    const r = await s.getCaseTypesForNonStaff('a');
    expect(find).toHaveBeenCalledWith({ schoolSlug: 'a', isActive: true });
    expect(r).toEqual([{ _id: id, caseGroup: 'Transport', name: 'Bus Delay', description: null }]);
  });
});

describe('createCase: category + child validation for parents', () => {
  function build(typeRow: any) {
    const created: any[] = [];
    const caseModel: any = function (this: any, d: any) { Object.assign(this, d, { caseNumber: 'C1', save: async () => { created.push(this); } }); };
    const findOne = jest.fn(() => ({ lean: async () => typeRow }));
    const studentModel: any = { findOne: () => ({ select: () => ({ lean: async () => ({ firstName: 'Real', lastName: 'Name' }) }) }) };
    const s: any = new (ComplaintsService as any)({ findOne }, caseModel, {}, { sendEmail: jest.fn() }, studentModel);
    return { s, created, findOne };
  }
  it('a foreign or inactive caseTypeId (not found in this school, active) is 400 and nothing is saved', async () => {
    const { s, created, findOne } = build(null);
    const t = String(oid());
    await expect(s.createCase('a', { title: 't', description: 'd', caseTypeId: t }, parent)).rejects.toBeInstanceOf(BadRequestException);
    expect(findOne).toHaveBeenCalledWith({ _id: t, schoolSlug: 'a', isActive: true });
    expect(created).toHaveLength(0);
  });
  it('a malformed caseTypeId is 400', async () => {
    const { s } = build(null);
    await expect(s.createCase('a', { title: 't', description: 'd', caseTypeId: 'nope' }, parent)).rejects.toBeInstanceOf(BadRequestException);
  });
  it('a valid type sets group/type/SLA from the type; studentName comes from the student record, not the client', async () => {
    const { s, created } = build({ caseGroup: 'Transport', name: 'Bus Delay', slaHours: 24 });
    await s.createCase('a', { title: 't', description: 'd', caseTypeId: String(oid()), studentId: String(CHILD), studentName: 'Forged', slaHours: 168 }, parent);
    expect(created[0]).toMatchObject({ caseGroup: 'Transport', caseType: 'Bus Delay', slaHours: 24, studentName: 'Real Name' });
  });
});

describe('parent-filed cases are visible to campus-scoped staff', () => {
  const CAMPUS = String(oid());
  it('a case about a child takes the child\'s campus; a case about no child has no campus', async () => {
    const created: any[] = [];
    const caseModel: any = function (this: any, d: any) { Object.assign(this, d, { caseNumber: 'C1', save: async () => { created.push(this); } }); };
    const studentModel: any = { findOne: () => ({ select: () => ({ lean: async () => ({ firstName: 'A', lastName: 'B', campusId: CAMPUS }) }) }) };
    const s: any = new (ComplaintsService as any)({ findOne: async () => null }, caseModel, {}, { sendEmail: jest.fn() }, studentModel);
    await s.createCase('a', { title: 't', description: 'd', studentId: String(CHILD) }, parent);
    await s.createCase('a', { title: 't', description: 'd' }, parent);
    expect(String(created[0].campusId)).toBe(CAMPUS);
    expect(created[1].campusId).toBeNull();
  });
  it('the board and the ageing report match the staff member\'s campus OR no campus', async () => {
    const find = jest.fn(() => { const c: any = { sort: () => c, skip: () => c, limit: () => c, lean: async () => [] }; return c; });
    const countDocuments = jest.fn(async () => 0);
    const s: any = new (ComplaintsService as any)({}, { find, countDocuments }, {}, {}, {});
    const principal: any = { userId: 'u', role: 'principal', campusId: CAMPUS };
    await s.getCases('a', {}, principal);
    expect(find.mock.calls[0][0].$or).toEqual([{ campusId: CAMPUS }, { campusId: null }, { campusId: { $exists: false } }]);
    await s.getAgingReport('a', principal);
    expect(find.mock.calls[1][0].$or).toBeDefined();
  });
});
