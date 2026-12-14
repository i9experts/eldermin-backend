import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { randomInt } from 'crypto';
import * as bcrypt from 'bcryptjs';
import { Student, StudentDocument } from '../students/schemas/student.schema';
import { User, UserDocument } from '../modules/organization/schemas/user.schema';
import { Tenant } from '../modules/organization/schemas/tenant.schema';
import { normalizeStudentUsername } from '../modules/auth/auth.service';
import { resolveCampusScope } from '../auth/scope.util';
import { gradeMatcher, sectionMatcher } from '../common/utils/class-match.util';

export interface StaffCtx { schoolSlug: string; tenantId?: string; institutionId?: string; user: any }

/** What a teacher prints and hands to the student. The password is only ever returned here, once. */
export interface LoginSlip {
  studentId: string; name: string; grade: string; section: string; rollNumber: string;
  schoolCode: string; loginId: string; password: string;
}

// Short, easy-to-type words for first passwords that a young student can copy from a slip.
const WORDS = ['Apple', 'Mango', 'River', 'Cloud', 'Tiger', 'Eagle', 'Lemon', 'Pearl', 'Maple', 'Olive', 'Coral', 'Amber',
  'Comet', 'Falcon', 'Lotus', 'Ocean', 'Orbit', 'Panda', 'Rocket', 'Sunny', 'Zebra', 'Bison', 'Cedar', 'Daisy', 'Ember',
  'Globe', 'Honey', 'Iris', 'Jade', 'Kiwi', 'Lilac', 'Melon', 'North', 'Opal', 'Piano', 'Quill', 'Robin', 'Swan', 'Tulip', 'Violet'];

export function studentPassword(): string {
  return `${WORDS[randomInt(WORDS.length)]}${randomInt(1000, 10000)}`;
}

const fullName = (s: any) => `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Student';

@Injectable()
export class StudentLoginsService {
  constructor(
    @InjectModel(Student.name) private studentModel: Model<StudentDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(Tenant.name) private tenantModel: Model<any>,
  ) {}

  private tenantObjectId(ctx: StaffCtx) {
    if (!ctx.tenantId || !Types.ObjectId.isValid(ctx.tenantId)) throw new BadRequestException('Your login has no school attached - sign in again');
    return new Types.ObjectId(ctx.tenantId);
  }

  private async schoolCode(ctx: StaffCtx): Promise<string> {
    const t: any = await this.tenantModel.findById(this.tenantObjectId(ctx), { slug: 1 }).lean();
    return t?.slug || ctx.schoolSlug;
  }

  /** Students this staff member may manage logins for (own campus for campus-level roles). */
  private studentFilter(ctx: StaffCtx, extra: Record<string, any> = {}) {
    const filter: any = { schoolSlug: ctx.schoolSlug, ...extra };
    const campusId = resolveCampusScope(ctx.user || {});
    if (campusId) filter.campusId = String(campusId);
    return filter;
  }

  private async loadStudent(ctx: StaffCtx, studentId: string) {
    if (!Types.ObjectId.isValid(studentId)) throw new NotFoundException('Student not found');
    const s: any = await this.studentModel.findOne(this.studentFilter(ctx, { _id: new Types.ObjectId(studentId) })).lean();
    if (!s) throw new NotFoundException('Student not found');
    return s;
  }

  private async loginFor(ctx: StaffCtx, studentId: any) {
    return this.userModel.findOne({ tenantId: this.tenantObjectId(ctx), linkedStudentId: new Types.ObjectId(String(studentId)), primaryRole: 'student' });
  }

  /** The signed-in student's own summary for the portal header and home page. */
  async me(user: any) {
    const id = String(user?.linkedStudentId || '');
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Student not found');
    const s: any = await this.studentModel.findOne({ _id: new Types.ObjectId(id), schoolSlug: user.schoolSlug },
      { firstName: 1, lastName: 1, grNo: 1, admissionNumber: 1, currentGrade: 1, currentSection: 1, currentRollNumber: 1, currentAcademicYear: 1, photo: 1, campusId: 1, houseGroup: 1 }).lean();
    if (!s) throw new NotFoundException('Student not found');
    const [tenant, campus]: any[] = await Promise.all([
      user.tenantId && Types.ObjectId.isValid(user.tenantId) ? this.tenantModel.findById(user.tenantId, { displayName: 1, slug: 1 }).lean() : null,
      s.campusId && Types.ObjectId.isValid(String(s.campusId)) ? this.studentModel.db.collection('campuses').findOne({ _id: new Types.ObjectId(String(s.campusId)) }, { projection: { name: 1 } }) : null,
    ]);
    return {
      studentId: String(s._id), name: fullName(s), firstName: s.firstName || '', grNo: s.grNo || s.admissionNumber || '',
      grade: s.currentGrade || '', section: s.currentSection || '', rollNumber: s.currentRollNumber || '',
      academicYear: s.currentAcademicYear || '', house: s.houseGroup || '', photo: s.photo || null,
      campus: campus?.name || null, school: tenant?.displayName || '', schoolCode: tenant?.slug || user.schoolSlug,
    };
  }

  /** A class's students with whether each has a login, for the Student Logins screen. */
  async list(ctx: StaffCtx, q: { grade?: string; section?: string }) {
    if (!q.grade) throw new BadRequestException('Choose a class');
    const extra: any = { status: 'active', currentGrade: gradeMatcher(q.grade) };
    if (q.section) extra.currentSection = sectionMatcher(q.section);
    const students: any[] = await this.studentModel.find(this.studentFilter(ctx, extra),
      { firstName: 1, lastName: 1, grNo: 1, admissionNumber: 1, currentGrade: 1, currentSection: 1, currentRollNumber: 1 }).lean();
    const users: any[] = await this.userModel.find(
      { tenantId: this.tenantObjectId(ctx), primaryRole: 'student', linkedStudentId: { $in: students.map((s) => s._id) } },
      { linkedStudentId: 1, username: 1, isActive: 1, lastLoginAt: 1 },
    ).lean();
    const byStudent = new Map(users.map((u) => [String(u.linkedStudentId), u]));
    return {
      schoolCode: await this.schoolCode(ctx),
      students: students.map((s) => {
        const u = byStudent.get(String(s._id));
        return {
          studentId: String(s._id), name: fullName(s), grNo: s.grNo || s.admissionNumber || '',
          grade: s.currentGrade || '', section: s.currentSection || '', rollNumber: s.currentRollNumber || '',
          // Show the Student ID the way it's printed on the slip (e.g. "GR-0012"), not its stored form.
          login: u ? { loginId: normalizeStudentUsername(s.grNo || s.admissionNumber) === u.username ? (s.grNo || s.admissionNumber) : u.username, active: u.isActive !== false, lastLoginAt: u.lastLoginAt || null } : null,
        };
      }).sort((a, b) => (parseInt(a.rollNumber, 10) || 9999) - (parseInt(b.rollNumber, 10) || 9999) || a.name.localeCompare(b.name)),
    };
  }

  /**
   * Creates logins for the given students that don't have one. The Student
   * ID is their GR number (else admission number); if two students would
   * clash, the later one falls back to their unique Eldermin student ID.
   */
  async create(ctx: StaffCtx, studentIds: string[]) {
    if (!Array.isArray(studentIds) || !studentIds.length) throw new BadRequestException('Choose at least one student');
    if (studentIds.length > 500) throw new BadRequestException('At most 500 students at a time');
    const tenantId = this.tenantObjectId(ctx);
    const ids = studentIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
    const students: any[] = await this.studentModel.find(this.studentFilter(ctx, { _id: { $in: ids } })).lean();
    const existing = new Set((await this.userModel.find({ tenantId, primaryRole: 'student', linkedStudentId: { $in: ids } }, { linkedStudentId: 1 }).lean())
      .map((u: any) => String(u.linkedStudentId)));
    const schoolCode = await this.schoolCode(ctx);
    const slips: LoginSlip[] = [];
    const skipped: { studentId: string; name: string; reason: string }[] = [];
    for (const id of studentIds) if (!students.some((s) => String(s._id) === id)) skipped.push({ studentId: id, name: '', reason: 'Student not found' });

    for (const s of students) {
      const name = fullName(s);
      if (s.status !== 'active') { skipped.push({ studentId: String(s._id), name, reason: `Student is ${s.status}` }); continue; }
      if (existing.has(String(s._id))) { skipped.push({ studentId: String(s._id), name, reason: 'Already has a login' }); continue; }
      const preferred = normalizeStudentUsername(s.grNo || s.admissionNumber);
      const fallback = normalizeStudentUsername(s.studentId) || `s${String(s._id).slice(-8)}`;
      let username = preferred && !(await this.userModel.exists({ tenantId, username: preferred })) ? preferred : fallback;
      if (await this.userModel.exists({ tenantId, username })) username = `s${String(s._id)}`;
      const password = studentPassword();
      try {
        await this.userModel.create({
          tenantId, institutionId: ctx.institutionId && Types.ObjectId.isValid(ctx.institutionId) ? new Types.ObjectId(ctx.institutionId) : undefined,
          // Students rarely have an email; this placeholder satisfies the
          // required field and can never receive mail (.invalid).
          email: `student-${s._id}@students.eldermin.invalid`,
          username, passwordHash: await bcrypt.hash(password, 10),
          profile: { firstName: s.firstName || '', lastName: s.lastName || '' },
          primaryRole: 'student', linkedStudentId: s._id, isActive: true,
        });
      } catch (e: any) {
        skipped.push({ studentId: String(s._id), name, reason: e?.code === 11000 ? 'Login ID already in use, try again' : 'Could not create the login' });
        continue;
      }
      slips.push({
        studentId: String(s._id), name, grade: s.currentGrade || '', section: s.currentSection || '', rollNumber: s.currentRollNumber || '',
        schoolCode, loginId: username === preferred ? (s.grNo || s.admissionNumber) : username, password,
      });
    }
    return { created: slips.length, slips, skipped };
  }

  /** New password for a student who forgot theirs; ends their open sessions. */
  async resetPassword(ctx: StaffCtx, studentId: string): Promise<LoginSlip> {
    const s = await this.loadStudent(ctx, studentId);
    const u = await this.loginFor(ctx, s._id);
    if (!u) throw new NotFoundException('This student has no login yet');
    const password = studentPassword();
    u.passwordHash = await bcrypt.hash(password, 10);
    u.tokenVersion = (u.tokenVersion || 0) + 1;
    await u.save();
    const sameAsGr = normalizeStudentUsername(s.grNo || s.admissionNumber) === u.username;
    return {
      studentId: String(s._id), name: fullName(s), grade: s.currentGrade || '', section: s.currentSection || '', rollNumber: s.currentRollNumber || '',
      schoolCode: await this.schoolCode(ctx), loginId: sameAsGr ? (s.grNo || s.admissionNumber) : u.username!, password,
    };
  }

  /** Turn a student's login off (signs them out at once) or back on. */
  async setActive(ctx: StaffCtx, studentId: string, active: boolean) {
    const s = await this.loadStudent(ctx, studentId);
    const u = await this.loginFor(ctx, s._id);
    if (!u) throw new NotFoundException('This student has no login yet');
    u.isActive = !!active;
    if (!active) { u.tokenVersion = (u.tokenVersion || 0) + 1; u.deactivatedAt = new Date(); u.deactivationReason = 'Disabled from Student Logins'; }
    else { u.deactivatedAt = undefined; u.deactivationReason = undefined; }
    await u.save();
    return { studentId: String(s._id), active: u.isActive };
  }
}
