// ============================================================
// STUDENTS SERVICE — Student 360 Business Logic
// Eldermin ERP | NestJS + MongoDB
// ============================================================

import { notifyGuardiansOfStudents } from '../common/utils/notify-guardians.util';
import { idForms } from '../common/utils/id-forms.util';
import {
  Injectable, NotFoundException, BadRequestException, ConflictException, Logger, Optional,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { BehaviourRecord, BehaviourRecordDocument } from '../behaviour/schemas/behaviour.schema';
import { mergeBehaviour360 } from './student-360-behaviour.util';
import { Model, Types } from 'mongoose';

import { Student, StudentDocument } from './schemas/student.schema';
import { SmsService } from '../email/sms.service';
import { UploadService } from '../upload/upload.service';
import { Family, FamilyDocument } from '../families/schemas/family.schema';
import { Campus, Grade, GradeDocument, AcademicYear, AcademicYearDocument } from '../organization/schemas/organization.schema';
import { GroupInstitution } from '../organization/schemas/group-institution.schema';
import { CalendarEvent, CalendarEventDocument } from '../school-calendar/schemas/calendar-event.schema';
import { FeeStructure, FeeStructureDocument, StudentFeeAssignment, StudentFeeAssignmentDocument } from '../finance/schemas/finance.schema';
import { StudentLeave, StudentLeaveDocument } from '../parent-portal/schemas/consent-and-leave.schema';
import { Notification, NotificationDocument } from '../parent-portal/schemas/notification-and-message.schema';
import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import * as fontkit from '@pdf-lib/fontkit';
import * as fs from 'fs';
import {
  StudentAttendance, StudentAttendanceDocument,
  StudentFee, StudentFeeDocument,
  Behaviour, BehaviourDocument,
  AssessmentResult, AssessmentResultDocument,
} from './schemas/student-supporting.schema';
import { MedicalRecord, MedicalRecordDocument } from './schemas/medical-record.schema';
import { StudentNote, StudentNoteDocument } from './schemas/student-note.schema';
import { StudentDocumentRecord, StudentDocumentRecordDocument } from './schemas/student-document-record.schema';
import { AcademicHistoryRecord, AcademicHistoryRecordDocument } from './schemas/academic-history-record.schema';
import { EnrollmentField, EnrollmentFieldDocument } from './schemas/enrollment-field.schema';
import { Syllabus, SyllabusDocument } from '../syllabus/schemas/syllabus.schema';
import { LessonProgress, LessonProgressDocument } from '../syllabus/schemas/lesson-progress.schema';
import { CourseEnrollment, CourseEnrollmentDocument } from '../syllabus/schemas/course-enrollment.schema';
import { computeLessonLock } from '../syllabus/lesson-lock.util';
import { buildCourseVisibilityFilter } from '../syllabus/course-visibility.util';
import { QuizAttempt, QuizAttemptDocument } from '../assessments/schemas/quiz-attempt.schema';
import {
  computeAttendanceRate, studentDayWeight, STUDENT_NON_SCHOOL_DAY_STATUSES,
  isBelowThreshold, DEFAULT_MIN_STUDENT_ATTENDANCE_PERCENT,
  computeWeekdayAbsencePattern, computeAttendanceStreaks,
} from '../compliance/attendance-compliance.util';

import {
  CreateStudentDto, UpdateStudentDto, StudentQueryDto,
  MarkAttendanceDto, BulkAttendanceDto, AttendanceQueryDto,
  CreateFeeDto, CollectFeeDto, FeeQueryDto,
  CreateBehaviourDto, UpdateBehaviourDto, BehaviourQueryDto,
  CreateAssessmentResultDto,
} from './dto/student.dto';
import { resolveCampusScope, ScopedUser } from '../auth/scope.util';
import { dedupeGuardians, guardianDedupeKey } from './guardian-dedupe.util';
import { normalizePhone } from '../common/utils/phone.util';
import { gradeMatcher, sectionMatcher, normalizeGradeName, normalizeSectionName } from '../common/utils/class-match.util';
import { resolveClassSectionScope } from '../auth/scope.util';
import { assertValidObjectId } from '../common/utils/object-id.util';
import { TEACHER_STUDENT_SELECT, stripTeacherSensitive } from './teacher-student-projection.util';
import { isTeacherCaller } from '../staff-portal/teacher-identity.util';

const paged = (page = 1, limit = 20) => ({ skip: (page - 1) * limit, limit });

const GRADE_MAP: Record<string, number> = {
  'A+': 4.0, 'A': 3.7, 'B+': 3.3, 'B': 3.0, 'B-': 2.7,
  'C+': 2.3, 'C': 2.0, 'D': 1.0, 'F': 0,
};

/** Pure word-wrap used by generateGrRegisterPdf's row layout (exported so
 * it's directly unit-testable without a real pdf-lib font). Splits `text`
 * into the lines it would actually take at `size` within `maxWidth`,
 * using `measure(text, size)` for each candidate line's rendered width -
 * callers pass a pdf-lib font's widthOfTextAtSize (with a fallback font
 * for glyphs the primary font can't encode, e.g. Arabic names). Knowing
 * the real line count up front - not just drawing with pdf-lib's own
 * `maxWidth` auto-wrap and hoping - is what lets the caller size each
 * row to fit instead of overlapping the next one. */
export function wrapTextLines(text: string, size: number, maxWidth: number, measure: (t: string, s: number) => number): string[] {
  const t = (text ?? '').toString().trim() || '—';
  const words = t.split(/\s+/);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (current && measure(candidate, size) > maxWidth) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : ['—'];
}

const percentToGrade = (pct: number): string => {
  if (pct >= 90) return 'A+';
  if (pct >= 80) return 'A';
  if (pct >= 70) return 'B+';
  if (pct >= 60) return 'B';
  if (pct >= 50) return 'C';
  if (pct >= 40) return 'D';
  return 'F';
};

/** Local-midnight day boundaries for an attendance calendar-day filter,
 * normalized the exact same way markAttendance/bulkMarkAttendance
 * normalize the `date` they write (`new Date(str); setHours(0,0,0,0)`).
 * Read-side filters used to parse `from`/`to` as raw UTC midnight with no
 * such normalization, so on a server not running in UTC a write and a
 * same-day read could land on different instants near the day boundary —
 * this keeps both sides using one definition of "what day is this". */
function dayBounds(dateStr: string): { start: Date; end: Date } {
  const start = new Date(dateStr);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
}

@Injectable()
export class StudentsService {
  private logger = new Logger('StudentsService');

  constructor(
    @InjectModel(Student.name) private studentModel: Model<StudentDocument>,
    @InjectModel(StudentAttendance.name) private attendanceModel: Model<StudentAttendanceDocument>,
    @InjectModel(StudentFee.name) private feeModel: Model<StudentFeeDocument>,
    @InjectModel(Behaviour.name) private behaviourModel: Model<BehaviourDocument>,
    @InjectModel(AssessmentResult.name) private resultModel: Model<AssessmentResultDocument>,
    @InjectModel('School') private schoolModel: Model<any>,
    @InjectModel(Family.name) private familyModel: Model<FamilyDocument>,
    @InjectModel(Campus.name) private campusModel: Model<any>,
    @InjectModel(Grade.name) private gradeModel: Model<GradeDocument>,
    @InjectModel(GroupInstitution.name) private institutionModel: Model<any>,
    @InjectModel(FeeStructure.name) private feeStructureModel: Model<FeeStructureDocument>,
    @InjectModel(StudentFeeAssignment.name) private studentFeeAssignmentModel: Model<StudentFeeAssignmentDocument>,
    @InjectModel(MedicalRecord.name) private medicalRecordModel: Model<MedicalRecordDocument>,
    @InjectModel(StudentNote.name) private studentNoteModel: Model<StudentNoteDocument>,
    @InjectModel(StudentDocumentRecord.name) private studentDocumentRecordModel: Model<StudentDocumentRecordDocument>,
    @InjectModel(AcademicHistoryRecord.name) private academicHistoryRecordModel: Model<AcademicHistoryRecordDocument>,
    @InjectModel(EnrollmentField.name) private enrollmentFieldModel: Model<EnrollmentFieldDocument>,
    @InjectModel(Syllabus.name) private syllabusModel: Model<SyllabusDocument>,
    @InjectModel(LessonProgress.name) private lessonProgressModel: Model<LessonProgressDocument>,
    @InjectModel(QuizAttempt.name) private quizAttemptModel: Model<QuizAttemptDocument>,
    @InjectModel(AcademicYear.name) private academicYearModel: Model<AcademicYearDocument>,
    @InjectModel(CalendarEvent.name) private calendarEventModel: Model<CalendarEventDocument>,
    private uploadService: UploadService,
    // B1: the Student 360 behaviour block is a union of behaviour_records (the Behaviour module / parent app store) and the
    // legacy student_behaviour. Optional so older constructions (specs) keep working: without it the block is legacy-only.
    @Optional() @InjectModel(BehaviourRecord.name) private behaviourRecordModel?: Model<BehaviourRecordDocument>,
    // LMS Phase 1: appended at the end and optional, same reasoning as
    // behaviourRecordModel above - every existing typed `new
    // StudentsService(...)` test construction keeps compiling unchanged.
    // Without it, getStudentLearning falls back to grade/section match
    // only (no 'manual'/elective course support in that one admin view).
    @Optional() @InjectModel(CourseEnrollment.name) private enrollmentModel?: Model<CourseEnrollmentDocument>,
    // Admin Leave Requests tab: school admins reviewing parent-submitted StudentLeave
    // requests regardless of class-teacher assignment (distinct from the class-teacher-only
    // review in staff-portal.service.ts). Optional, appended last, same reasoning as above.
    @Optional() @InjectModel(StudentLeave.name) private studentLeaveModel?: Model<StudentLeaveDocument>,
    @Optional() @InjectModel(Notification.name) private notificationModel?: Model<NotificationDocument>,
    // Absence/late SMS to guardians (per-school opt-in). Optional and last,
    // same reasoning as the models above.
    @Optional() private smsService?: SmsService,
  ) {}

  // ============================================================
  // SCHOOL CALENDAR GATE — master "school days" setting
  // ============================================================
  // Index matches JS Date.getDay() (0 = Sunday ... 6 = Saturday), and the
  // day codes stored in AcademicYear.workingDays.
  private static readonly WEEKDAY_CODES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

  // Resolves whether a given date is a valid day for a teacher to mark
  // attendance on: (1) its weekday must be in the school's configured
  // AcademicYear.workingDays, and (2) it must not fall under an
  // admin-published holiday/public_holiday CalendarEvent (School Calendar
  // module). A school that has never configured workingDays (schema
  // default stays, or genuinely has no AcademicYear record covering this
  // date) is NOT gated - `configured: false` - so this feature only takes
  // effect once an admin has deliberately set up their school calendar,
  // never silently blocking an existing school that hasn't touched it yet.
  async checkSchoolDay(schoolSlug: string, dateStr: string, grade?: string): Promise<{
    valid: boolean; configured: boolean; reason?: string;
  }> {
    const date = new Date(dateStr);
    date.setHours(0, 0, 0, 0);

    const year = await this.academicYearModel.findOne({
      schoolSlug, startDate: { $lte: date }, endDate: { $gte: date },
    }).lean();

    if (!year || !year.workingDays || year.workingDays.length === 0) {
      return { valid: true, configured: false };
    }

    const code = StudentsService.WEEKDAY_CODES[date.getDay()];
    if (!year.workingDays.includes(code)) {
      return {
        valid: false, configured: true,
        reason: `${date.toDateString()} is a ${code === 'sun' || code === 'sat' ? 'weekend' : 'non-school'} day under this school's configured school days (${year.workingDays.join(', ')})`,
      };
    }

    const holidayFilter: any = {
      schoolSlug,
      type: { $in: ['holiday', 'public_holiday'] },
      startDate: { $lte: date },
      endDate: { $gte: date },
    };
    // A holiday scoped to specific grade levels only blocks those grades;
    // an unscoped one (gradeLevels: []) applies school-wide.
    if (grade) holidayFilter.$or = [{ gradeLevels: { $size: 0 } }, { gradeLevels: grade }];
    else holidayFilter.gradeLevels = { $size: 0 };
    const holiday = await this.calendarEventModel.findOne(holidayFilter).lean();
    if (holiday) {
      return { valid: false, configured: true, reason: `${date.toDateString()} is a holiday: ${holiday.title}` };
    }

    return { valid: true, configured: true };
  }

  // ============================================================
  // STUDENT CRUD
  // ============================================================
  // ── Guardian Directory ────────────────────────────────────────
  // Guardians are embedded on Student.guardians[] - the schema's real,
  // intended design (confirmed against CreateStudentDto, which is how
  // the Enrollment Wizard correctly creates them). This aggregates
  // across that same data rather than maintaining a second, parallel
  // Guardian collection that would silently diverge from it - a
  // guardian added via the wizard must show up here, and vice versa.
  async getAllGuardians(schoolSlug: string, studentId?: string, search?: string, requestingUser?: ScopedUser) {
    const matchStage: any = { schoolSlug };
    if (studentId) matchStage._id = new Types.ObjectId(studentId);
    // Root cause of the "5 identical rows" report: this never applied the
    // campus scope every other student-listing endpoint (getStudents,
    // dashboard stats, reports, etc.) applies via resolveCampusScope. A
    // campus-scoped admin's Student Directory search correctly shows only
    // their own campus's record for a child - but this unwind ran over
    // every student in the whole school, across every campus, with no
    // scoping at all. If the same child/guardian data exists on more than
    // one campus (e.g. duplicate enrollment records left over from a
    // multi-campus import), the admin sees all of them here even though
    // their own Student Directory - and their role - only grants visibility
    // into one campus. Matches getStudents' pattern exactly: no requested
    // campusId here, so resolveCampusScope falls back to the caller's own
    // assigned campus for campus-/department-scoped roles, undefined (no
    // restriction) for institution/platform-level roles.
    if (requestingUser) {
      const scopedCampusId = resolveCampusScope(requestingUser, undefined);
      if (scopedCampusId) matchStage.campusId = scopedCampusId;
    }

    const pipeline: any[] = [
      { $match: matchStage },
      { $unwind: '$guardians' },
      {
        $project: {
          _id: '$guardians._id',
          name: '$guardians.name',
          relation: '$guardians.relation',
          phone: '$guardians.phone',
          email: '$guardians.email',
          occupation: '$guardians.occupation',
          employer: '$guardians.employer',
          isPrimary: '$guardians.isPrimary',
          isEmergencyContact: '$guardians.isEmergencyContact',
          studentId: '$_id',
          studentName: { $concat: ['$firstName', ' ', '$lastName'] },
        },
      },
    ];

    if (search) {
      pipeline.push({
        $match: {
          $or: [
            { name: { $regex: search, $options: 'i' } },
            { phone: { $regex: search, $options: 'i' } },
            { studentName: { $regex: search, $options: 'i' } },
          ],
        },
      });
    }

    return this.studentModel.aggregate(pipeline);
  }

  async addGuardianToStudent(studentId: string, schoolSlug: string, data: any) {
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug });
    if (!student) throw new NotFoundException('Student not found');

    student.guardians = student.guardians || [];

    // Real root cause of guardians appearing duplicated many times over
    // in the Guardian Directory: this push() had no duplicate check at
    // all - the same guardian could be added to the same student
    // repeatedly (e.g. via "Link to Another Child" if the same student
    // is accidentally re-selected, since nothing prevented that either).
    // Phone is the most reliable identifier for "is this the same real
    // person" - name alone risks false negatives on minor formatting
    // differences, but the same phone number linked twice to the same
    // student is never legitimate.
    // Stored in canonical E.164-style form (see phone.util.ts) so every
    // guardian phone written from here on is directly comparable - both to
    // other guardian records (this dedupe check) and to the number a
    // parent types into the parent app's WhatsApp login, which normalizes
    // the same way before querying guardians.phone.
    const newPhone = normalizePhone(data.phone);
    if (newPhone) {
      const newKey = guardianDedupeKey({ phone: newPhone });
      const alreadyLinked = student.guardians.some((g: any) => guardianDedupeKey(g) === newKey);
      if (alreadyLinked) {
        throw new BadRequestException(`This guardian (${newPhone}) is already linked to this student.`);
      }
    }

    student.guardians.push({
      name: `${data.firstName} ${data.lastName}`.trim(),
      relation: data.relation || 'guardian',
      phone: newPhone || undefined,
      email: data.email || undefined,
      occupation: data.occupation || undefined,
      employer: data.employer || undefined,
      isPrimary: data.isPrimary || false,
      isEmergencyContact: data.isEmergencyContact !== undefined ? data.isEmergencyContact : true,
    } as any);
    await student.save();
    return student;
  }

  /** Cleanup for the real damage already done by the missing duplicate
   * check above (and by the generic updateStudent path re-saving a
   * guardians[] array built client-side) - scans every student's
   * guardians[] array and collapses duplicates (same phone, or same name
   * if no phone was ever recorded) down to one entry each, keeping the
   * most complete record per duplicate (see guardian-dedupe.util.ts) so a
   * phone/email/occupation captured on one duplicate isn't lost just
   * because an earlier, sparser entry happened to be added first. Only
   * ever collapses duplicates within one student's own array - a guardian
   * linked to two different children (siblings) is untouched. Safe to run
   * repeatedly: already-deduped students are simply skipped. Returns a
   * summary rather than silently running, so an admin can see exactly
   * what was affected. */
  async deduplicateGuardians(schoolSlug: string) {
    // NOTE (raw-dump investigation): this filter only matches documents
    // where the top-level `guardians` field is actually a BSON array with
    // a second element - `'guardians.1': { $exists: true }` is evaluated
    // against the raw stored shape, before Mongoose casting/hydration ever
    // runs. If a document's `guardians` were ever stored as something
    // other than a plain array (null, a single embedded object left over
    // from old data, etc.) this query would simply not match it - the
    // document is silently excluded from `students` below, with no error,
    // no log line, nothing in the returned summary. That's a real gap:
    // an admin reading "no duplicate guardian entries found" cannot tell
    // the difference between "genuinely no duplicates" and "some students
    // were never examined because their guardians field isn't shaped like
    // a normal array." Left as-is for now (no confirmed case of this in
    // production data - the debug-guardians-raw endpoint below is how we
    // check), but flagging here since it was asked for specifically.
    const students = await this.studentModel.find({ schoolSlug, 'guardians.1': { $exists: true } });
    let studentsFixed = 0;
    let duplicatesRemoved = 0;
    let errors = 0;
    const affected: { studentId: string; studentName: string; removedCount: number }[] = [];

    for (const student of students) {
      try {
        const deduped = dedupeGuardians(student.guardians as any[]);
        const removed = student.guardians.length - deduped.length;
        if (removed > 0) {
          student.guardians = deduped as any;
          await student.save();
          studentsFixed++;
          duplicatesRemoved += removed;
          affected.push({ studentId: String(student._id), studentName: `${student.firstName} ${student.lastName}`, removedCount: removed });
        }
      } catch (err: any) {
        // Previously any save() failure here (e.g. a validation error
        // tripped by the now-deduped array) would propagate straight out
        // of the whole batch, aborting the loop for every student not yet
        // processed and discarding the summary of everyone already fixed
        // - the caller would just see a bare 500 with no indication which
        // student caused it or that earlier fixes had already landed.
        // Log it explicitly and keep going so one bad document can't hide
        // the results for the rest of the school.
        errors++;
        this.logger.error(
          `deduplicateGuardians: failed to save student ${student._id} (${student.firstName} ${student.lastName}): ${err?.message || err}`,
          err?.stack,
        );
      }
    }

    return { studentsFixed, duplicatesRemoved, errors, affected };
  }

  // ============================================================
  // TEMPORARY DEBUG ENDPOINT — remove once the guardian-duplication
  // mystery on student 6a6a2b6ca08864e4e84bbe96 is resolved. Returns the
  // RAW, unprojected `guardians` array exactly as Mongoose/MongoDB gives
  // it back, plus a same-content duplicate check across the array - no
  // aggregation, no dedupe, no summarization. SUPERADMIN-gated (see
  // @Roles(UserRole.SUPER_ADMIN) on the controller route).
  // ============================================================
  async debugGuardiansRaw(id: string) {
    // Two reads on purpose: a hydrated Mongoose document (so we can see
    // what the app's normal read paths - getStudentById, the Profile tab
    // - actually receive after casting), and a .lean() plain-object read
    // (so we see exactly what's on disk, with no Mongoose defaults/casting
    // applied on top). If these two ever disagree, that's the fault line.
    const hydrated = await this.studentModel.findById(id);
    const lean = await this.studentModel.findById(id).lean();

    if (!hydrated || !lean) {
      throw new NotFoundException(`Student ${id} not found (checked with no schoolSlug filter)`);
    }

    const buildDump = (guardiansRaw: any) => {
      const isArray = Array.isArray(guardiansRaw);
      const guardians = isArray ? guardiansRaw : guardiansRaw == null ? [] : [guardiansRaw];

      // The Guardian sub-schema is declared `@Schema({ _id: false })` (see
      // src/students/schemas/student.schema.ts), so guardian sub-documents
      // do NOT get an auto-generated _id - there is nothing to disambiguate
      // two pushes of identical data. Recorded here explicitly rather than
      // assumed, since the investigation asked to verify this rather than
      // take it on faith.
      const subdocIds = guardians.map((g: any) => (g && typeof g === 'object' ? g._id : undefined));
      const hasAnySubdocId = subdocIds.some((v: any) => v !== undefined && v !== null);

      // Duplicate check on VISIBLE field content (name/relation/phone/email/
      // isPrimary), independent of any _id - this is what would make two
      // array entries genuinely indistinguishable to a human looking at the
      // Guardian Directory or the Profile tab.
      const contentKeyOf = (g: any) =>
        JSON.stringify({
          name: g?.name, relation: g?.relation, phone: g?.phone, email: g?.email,
          occupation: g?.occupation, employer: g?.employer,
          isPrimary: g?.isPrimary, isEmergencyContact: g?.isEmergencyContact,
        });
      const contentCounts = new Map<string, number>();
      for (const g of guardians) {
        const key = contentKeyOf(g);
        contentCounts.set(key, (contentCounts.get(key) || 0) + 1);
      }
      const duplicateContentGroups = [...contentCounts.entries()]
        .filter(([, count]) => count > 1)
        .map(([key, count]) => ({ count, guardian: JSON.parse(key) }));

      return {
        guardiansFieldWasAnArray: isArray,
        guardiansFieldRawType: guardiansRaw === null ? 'null' : typeof guardiansRaw,
        length: guardians.length,
        guardians, // full raw entries, every field, untouched
        guardianSubSchemaHasIdDisabled: true, // @Schema({ _id: false }) - see student.schema.ts
        anySubdocumentHasAnId: hasAnySubdocId,
        subdocumentIds: subdocIds,
        duplicateContentGroups,
      };
    };

    return {
      studentId: id,
      schoolSlug: (lean as any).schoolSlug,
      campusId: (lean as any).campusId,
      hydrated: buildDump((hydrated as any).guardians),
      lean: buildDump((lean as any).guardians),
    };
  }

  // ============================================================
  // ROLL NUMBER DUPLICATE GUARD
  // ============================================================
  // Nothing anywhere previously stopped two students in the same class
  // from being saved with the identical roll number - no unique index, no
  // validation in any of the write paths (Add Student, Student 360 edit,
  // Admissions enrollment, CSV import). Grade/section are free-text
  // strings with no FK (see class-match.util.ts), so the check has to
  // tolerate every stored spelling ('Grade 3' vs '3' vs 'G3', 'Section A'
  // vs 'A') the same way getStudents/gradeMatcher/sectionMatcher already
  // do, or it would miss real collisions / false-flag non-collisions.

  /** The highest numeric roll number currently assigned to an active
   * student in this class - used both to reject a duplicate with a useful
   * "try the next one" message, and to let the UI suggest the next free
   * number before the admin even picks one. Non-numeric roll numbers
   * (rare, but free-text) are ignored for the "last used" calculation. */
  async getLastRollNumberInClass(schoolSlug: string | undefined, grade?: string, section?: string, academicYear?: string): Promise<number | null> {
    if (!grade || !schoolSlug) return null;
    const filter: any = { schoolSlug, status: 'active', currentGrade: gradeMatcher(grade) };
    if (section) filter.currentSection = sectionMatcher(section);
    if (academicYear) filter.currentAcademicYear = academicYear;
    const rows = await this.studentModel.find(filter).select('currentRollNumber').lean();
    const numeric = rows
      .map((r: any) => parseInt(String(r.currentRollNumber ?? '').trim(), 10))
      .filter((n) => Number.isFinite(n));
    return numeric.length ? Math.max(...numeric) : null;
  }

  private async findRollNumberCollision(
    schoolSlug: string | undefined, grade: string | undefined, section: string | undefined,
    academicYear: string | undefined, rollNumber: string | undefined, excludeStudentId?: string,
  ): Promise<{ firstName?: string; lastName?: string } | null> {
    const trimmed = String(rollNumber ?? '').trim();
    if (!trimmed || !grade || !schoolSlug) return null;
    const filter: any = { schoolSlug, status: 'active', currentGrade: gradeMatcher(grade), currentRollNumber: trimmed };
    if (section) filter.currentSection = sectionMatcher(section);
    if (academicYear) filter.currentAcademicYear = academicYear;
    if (excludeStudentId) filter._id = { $ne: excludeStudentId };
    return this.studentModel.findOne(filter).select('firstName lastName').lean() as any;
  }

  /** Throws ConflictException if `rollNumber` is already held by another
   * active student in the same class - called from every entry point that
   * can set/change a student's roll number (createStudent, updateStudent,
   * createFromEnrollment, commitBulkImport). Reminds the admin of the
   * class's current last-used sequence number so they can just pick the
   * next one, rather than guessing a second time. */
  private async assertRollNumberAvailable(
    schoolSlug: string | undefined, grade: string | undefined, section: string | undefined,
    academicYear: string | undefined, rollNumber: string | undefined, excludeStudentId?: string,
  ): Promise<void> {
    const trimmed = String(rollNumber ?? '').trim();
    if (!trimmed) return;
    const collision = await this.findRollNumberCollision(schoolSlug, grade, section, academicYear, trimmed, excludeStudentId);
    if (!collision) return;
    const last = await this.getLastRollNumberInClass(schoolSlug, grade, section, academicYear);
    const holderName = [collision.firstName, collision.lastName].filter(Boolean).join(' ') || 'another student';
    const classLabel = [grade, section].filter(Boolean).join(' - ');
    throw new ConflictException(
      `Roll number ${trimmed} is already assigned to ${holderName} in ${classLabel || 'this class'}.` +
      (last !== null ? ` The last roll number currently used in this class is ${last} - try ${last + 1} or another free number.` : ' Please choose a different roll number.'),
    );
  }

  async createStudent(dto: CreateStudentDto): Promise<Student> {
    await this.assertRollNumberAvailable(dto.schoolSlug, dto.currentGrade, dto.currentSection, dto.currentAcademicYear, dto.currentRollNumber);

    // studentId is required + unique on the schema but was never being
    // generated here (only the bulk-import path did this) - every single
    // create via this method was guaranteed to fail Mongoose's required-
    // field validation before this fix, surfacing as a bare 500 with no
    // useful message since nothing caught it.
    const year = new Date().getFullYear();
    let studentId: string;
    do {
      const random = Math.floor(1000 + Math.random() * 9000);
      studentId = `STU-${year}-${random}`;
    } while (await this.studentModel.exists({ studentId }));

    let admissionNumber = dto.admissionNumber;
    if (!admissionNumber) {
      do {
        const random = Math.floor(1000 + Math.random() * 9000);
        admissionNumber = `ADM-${year}-${random}`;
      } while (await this.studentModel.exists({ admissionNumber, schoolSlug: dto.schoolSlug }));
    }

    try {
      // Normalize guardian phones the same way addGuardianToStudent /
      // updateStudent / bulk-import already do (see phone.util.ts) - this
      // is the create-a-brand-new-student path (the one enrollment/"Add
      // Student" actually uses), so it's the most common way a guardian's
      // WhatsApp number first enters the database. Missing normalization
      // here meant a number typed with dashes/spaces at enrollment time
      // (e.g. "0315-2711020") got persisted exactly as typed and could
      // never match the parent app's normalized WhatsApp login lookup.
      const guardians = Array.isArray(dto.guardians)
        ? dto.guardians.map((g) => ({ ...g, phone: normalizePhone(g?.phone) || undefined }))
        : dto.guardians;
      const student = new this.studentModel({ ...dto, guardians, studentId, admissionNumber });
      await student.save();

      // Mirror any structured medical detail the Enrollment Wizard collected
      // into the real MedicalRecord the Health tab actually reads/writes -
      // student.medical only stores the simple bloodGroup/doctorName/etc
      // fields, so without this the wizard's allergy/condition/medication
      // detail, emergency action, and PE/dietary restrictions would be
      // captured and validated but never show up anywhere again.
      const m = dto.medical as any;
      const hasMedicalDetail = m && (
        m.bloodGroup || m.allergyItems?.length || m.conditionItems?.length ||
        m.medicationItems?.length || m.emergencyAction || m.peRestrictions ||
        m.dietaryRestrictions || m.doctorName
      );
      if (hasMedicalDetail) {
        await this.medicalRecordModel.create({
          studentId: student._id,
          schoolSlug: dto.schoolSlug,
          bloodGroup: m.bloodGroup || 'unknown',
          allergies: m.allergyItems || [],
          conditions: m.conditionItems || [],
          medications: m.medicationItems || [],
          emergencyAction: m.emergencyAction,
          peRestrictions: m.peRestrictions,
          dietaryRestrictions: m.dietaryRestrictions,
          familyDoctor: m.doctorName ? { name: m.doctorName, phone: m.doctorPhone, clinic: m.doctorClinic } : undefined,
        });
      }

      return student;
    } catch (err: any) {
      // A real, readable message (e.g. "firstName is required") instead of
      // an unhandled exception bubbling into a generic 500 - the previous
      // behavior for any Mongoose validation failure on this path.
      if (err?.name === 'ValidationError') {
        const fields = Object.keys(err.errors || {}).join(', ');
        throw new BadRequestException(`Could not create student - missing or invalid: ${fields}`);
      }
      if (err?.code === 11000) {
        throw new ConflictException('A student with this ID already exists - please try again');
      }
      throw err;
    }
  }

  // Called automatically when Enrollment is completed
  async createFromEnrollment(enrollmentData: {
    applicantId: string; studentName: string; firstName: string;
    lastName: string; grade: string; section?: string; campusId: string;
    admissionNumber: string; admissionDate: Date; schoolSlug: string;
    academicYear: string; enrollmentId: string;
    grNo?: string; rollNumber?: string;
  }): Promise<Student> {
    const existing = await this.studentModel.findOne({
      admissionNumber: enrollmentData.admissionNumber,
      schoolSlug: enrollmentData.schoolSlug,
    });
    if (existing) return existing;

    await this.assertRollNumberAvailable(enrollmentData.schoolSlug, enrollmentData.grade, enrollmentData.section, enrollmentData.academicYear, enrollmentData.rollNumber);

    const student = new this.studentModel({
      firstName: enrollmentData.firstName,
      lastName: enrollmentData.lastName,
      currentGrade: enrollmentData.grade,
      currentSection: enrollmentData.section,
      currentAcademicYear: enrollmentData.academicYear,
      campusId: enrollmentData.campusId,
      admissionNumber: enrollmentData.admissionNumber,
      admissionDate: enrollmentData.admissionDate,
      applicantId: new Types.ObjectId(enrollmentData.applicantId),
      enrollmentId: new Types.ObjectId(enrollmentData.enrollmentId),
      schoolSlug: enrollmentData.schoolSlug,
      status: 'active',
      grNo: enrollmentData.grNo,
      currentRollNumber: enrollmentData.rollNumber,
    });
    return student.save();
  }

  async getDistinctGradesSections(schoolSlug: string) {
    // Source of truth is the Institution Setup Grade/Section master
    // (same collection Classes & Sections and the Add/Edit-Student
    // dropdowns read from) - NOT raw distinct values off Student
    // documents. currentGrade/currentSection are free-text strings with
    // no FK, so student-derived distincts picked up every typo/casing
    // variant and grade+section mix-up ever saved (e.g. CSV import),
    // showing e.g. 8 "classes" in this filter for a school with only 4
    // real ones in Classes & Sections.
    const masterGrades = await this.gradeModel.find({ schoolSlug, isActive: true }).sort({ displayOrder: 1, name: 1 }).lean();
    if (masterGrades.length > 0) {
      const sectionNames = new Set<string>();
      for (const g of masterGrades) {
        for (const s of g.sections || []) {
          if ((s as any).isActive !== false && s.name) sectionNames.add(s.name);
        }
      }
      return {
        grades: masterGrades.map((g) => g.name).filter(Boolean),
        sections: Array.from(sectionNames).sort(),
      };
    }
    // Fallback only for a school with no Grade master set up yet (e.g.
    // activated directly from a CRM lead, skipping the self-service
    // wizard) - real students still carry grade/section as plain
    // strings, so filtering is still possible even though nothing has
    // been curated in Institution Setup yet.
    const grades: string[] = await this.studentModel.distinct('currentGrade', { schoolSlug });
    const sections: string[] = await this.studentModel.distinct('currentSection', { schoolSlug });
    return {
      grades: grades.filter(Boolean).sort(),
      sections: sections.filter(Boolean).sort(),
    };
  }

  private escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  /**
   * Explains a "why does the class/section roster show fewer students than
   * expected" report (e.g. Finance's "Assign Fee -> Whole Class" bulk
   * preview) instead of leaving the admin to guess. Runs the exact same
   * filters getStudents does for a grade/section (status + campus scope)
   * so the counts line up with what a bulk action would actually target,
   * then breaks out every student EXCLUDED by those filters by the reason
   * they were excluded - a status other than 'active', or a campus that
   * doesn't match the caller's scope.
   */
  async getClassRosterDiagnostic(schoolSlug: string, grade: string, section: string | undefined, requestingUser?: ScopedUser) {
    const baseFilter: any = { schoolSlug, currentGrade: grade };
    if (section) baseFilter.currentSection = section;

    const effectiveCampusId = requestingUser ? resolveCampusScope(requestingUser, undefined) : undefined;

    const [totalInClass, byStatus, activeInScope] = await Promise.all([
      this.studentModel.countDocuments(baseFilter),
      this.studentModel.aggregate([
        { $match: baseFilter },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      this.studentModel.countDocuments({
        ...baseFilter,
        status: 'active',
        ...(effectiveCampusId ? { campusId: effectiveCampusId } : {}),
      }),
    ]);

    let excludedByCampus = 0;
    if (effectiveCampusId) {
      excludedByCampus = await this.studentModel.countDocuments({
        ...baseFilter,
        status: 'active',
        campusId: { $ne: effectiveCampusId },
      });
    }

    return {
      totalInClass,
      activeCount: activeInScope,
      byStatus: byStatus.map((r: any) => ({ status: r._id || 'unset', count: r.count })),
      excludedByCampus,
      scopedToCampusId: effectiveCampusId || null,
    };
  }

  async getStudents(schoolSlug: string, query: StudentQueryDto, requestingUser?: ScopedUser) {
    const { page, limit, search, sortBy, sortOrder,
      grade, section, status, gender, academicYear, scholarshipHolder, specialNeeds, campusId } = query;
    const { skip } = paged(page, limit);
    const teacher = isTeacherCaller(requestingUser);

    const filter: any = { schoolSlug };
    const effectiveCampusId = requestingUser ? resolveCampusScope(requestingUser, campusId) : campusId;
    if (effectiveCampusId) filter.campusId = effectiveCampusId;
    // Case/format-tolerant, not a raw exact-match $in - currentGrade/
    // currentSection are free-text with no FK to the real Grade/Section
    // master (see getDistinctGradesSections), so a caller filtering by the
    // master's canonical spelling (e.g. an Assessment's grade field, which
    // IS sourced from the master) previously matched zero students whose
    // currentGrade was written in a different format ("Grade-1" vs
    // "GRADE-1") - exactly the "No active students found" bug reported on
    // Assessments' Enter Marks screen. gradeMatcher/sectionMatcher already
    // existed for this same problem in teacher-class scoping.
    if (grade?.length) filter.currentGrade = { $in: grade.map((g) => gradeMatcher(g)) };
    if (section?.length) filter.currentSection = { $in: section.map((s) => sectionMatcher(s)) };
    if (status) filter.status = status;
    if (gender) filter.gender = gender;
    if (academicYear) filter.currentAcademicYear = academicYear;
    if (scholarshipHolder !== undefined) filter.scholarshipHolder = scholarshipHolder;
    if (specialNeeds !== undefined) filter.specialNeeds = specialNeeds;
    if (search) {
      // Escaped before going into $regex - an unescaped user-supplied
      // search string let a school admin (unintentionally) or anyone
      // else (intentionally) submit regex metacharacters straight into a
      // MongoDB query, from a plain search box - both a ReDoS risk (e.g.
      // pathological alternation/repetition patterns) and a way to widen
      // matches beyond what a literal search was meant to find.
      const safeSearch = this.escapeRegex(search);
      filter.$or = [
        { firstName: { $regex: safeSearch, $options: 'i' } },
        { lastName: { $regex: safeSearch, $options: 'i' } },
        { studentId: { $regex: safeSearch, $options: 'i' } },
        // GR # is the school's own permanent register number - the most
        // common thing an admin actually has on hand when tracking down a
        // student, and critically, a case where TWO students sharing the
        // same GR # (a real data-entry mistake) must both surface in the
        // results rather than silently pointing at just one of them.
        { grNo: { $regex: safeSearch, $options: 'i' } },
        { admissionNumber: { $regex: safeSearch, $options: 'i' } },
        // B5: a teacher must not be able to probe guardian phone numbers through search.
        ...(teacher ? [] : [{ 'guardians.phone': { $regex: safeSearch, $options: 'i' } }]),
        { 'guardians.email': { $regex: safeSearch, $options: 'i' } },
      ];
    }

    const sort: any = {};
    sort[sortBy || 'createdAt'] = sortOrder === 'asc' ? 1 : -1;

    // B5: the teacher role gets a DB-side exclusion projection and no fee lookups at all.
    if (teacher) {
      const [tdata, ttotal] = await Promise.all([
        this.studentModel.find(filter).select(TEACHER_STUDENT_SELECT).sort(sort).skip(skip).limit(limit!),
        this.studentModel.countDocuments(filter),
      ]);
      return { data: stripTeacherSensitive(tdata.map((s: any) => (s.toObject ? s.toObject() : s))), meta: { total: ttotal, page, limit, pages: Math.ceil(ttotal / limit!) } };
    }

    const [data, total] = await Promise.all([
      this.studentModel.find(filter).sort(sort).skip(skip).limit(limit!),
      this.studentModel.countDocuments(filter),
    ]);

    // Monthly Tuition Fee - not a field on Student at all. An explicit
    // per-student StudentFeeAssignment (set via Finance's "Assign Fee"
    // screen) always wins when one is in force for the student today -
    // same assignment-first/auto-match-fallback precedence
    // generateInvoices uses, so this list agrees with what actually gets
    // billed. Falls back to the grade/section/campus/academicYear
    // auto-match against FeeStructure only when a student has no active
    // assignment, so a school that never touches "Assign Fee" sees no
    // change in behaviour. Both batch-fetched once for the whole page
    // rather than queried per student (N+1).
    const tuitionLineAmount = (structure: any): number | null => {
      const tuitionLine = (structure?.items || []).find((i: any) => i.feeHead?.toLowerCase().includes('tuition'));
      return tuitionLine ? tuitionLine.amount : null;
    };
    const activeStructures = await this.feeStructureModel.find({ schoolSlug, isActive: true }).lean();
    const feeStructureById = new Map(activeStructures.map((fs: any) => [String(fs._id), fs]));
    const now = new Date();
    const activeAssignments = await this.studentFeeAssignmentModel.find({
      schoolSlug, isActive: true, studentId: { $in: data.map((s: any) => s._id) },
    }).lean();
    const assignmentByStudent = new Map<string, any>();
    for (const a of activeAssignments as any[]) {
      if (new Date(a.effectiveFrom) > now || (a.effectiveTo && new Date(a.effectiveTo) < now)) continue;
      assignmentByStudent.set(String(a.studentId), a);
    }
    // An assignment can (and routinely does, e.g. a grandfathered student
    // kept on last year's pricing) point at a FeeStructure that's since
    // been deactivated - assignFeeStructure() never required isActive at
    // assignment time, only existence. feeStructureById above is the
    // current-catalog pool for the auto-match fallback below; an
    // assignment's own referenced structure must resolve regardless of
    // that flag, or every grandfathered student silently shows "-" again.
    const assignedStructureIds = [...new Set([...assignmentByStudent.values()].map((a: any) => String(a.feeStructureId)))]
      .filter(id => !feeStructureById.has(id));
    if (assignedStructureIds.length > 0) {
      const assignedStructures = await this.feeStructureModel.find({ _id: { $in: assignedStructureIds }, schoolSlug }).lean();
      for (const fs of assignedStructures) feeStructureById.set(String((fs as any)._id), fs);
    }
    const tuitionAmountFor = (s: any): number | null => {
      const assignment = assignmentByStudent.get(String(s._id));
      if (assignment) {
        const structure = feeStructureById.get(String(assignment.feeStructureId));
        if (structure) return tuitionLineAmount(structure);
      }
      let best: { structure: any; specificity: number } | null = null;
      for (const fs of activeStructures) {
        if (fs.grade !== s.currentGrade) continue;
        if (fs.academicYear && s.currentAcademicYear && fs.academicYear !== s.currentAcademicYear) continue;
        if (fs.section && fs.section !== s.currentSection) continue;
        if (fs.campus && s.campusId && fs.campus !== String(s.campusId)) continue;
        const specificity = (fs.section ? 1 : 0) + (fs.campus ? 1 : 0) + (fs.academicYear ? 1 : 0);
        if (!best || specificity > best.specificity) best = { structure: fs, specificity };
      }
      return best ? tuitionLineAmount(best.structure) : null;
    };
    const dataWithFees = data.map((s: any) => {
      const obj = s.toObject ? s.toObject() : s;
      return { ...obj, monthlyTuitionFee: tuitionAmountFor(obj) };
    });

    return { data: dataWithFees, meta: { total, page, limit, pages: Math.ceil(total / limit!) } };
  }

  async getStudentById(id: string, schoolSlug: string): Promise<Student> {
    assertValidObjectId(id, 'student');
    const student = await this.studentModel.findOne({ _id: id, schoolSlug });
    if (!student) throw new NotFoundException('Student not found');
    return student;
  }

  async getStudentByStudentId(studentId: string, schoolSlug: string): Promise<Student> {
    const student = await this.studentModel.findOne({ studentId, schoolSlug });
    if (!student) throw new NotFoundException('Student not found');
    return student;
  }

  async updateStudent(id: string, schoolSlug: string, dto: UpdateStudentDto): Promise<Student> {
    // `medical` is a nested sub-document (bloodGroup, allergies, doctorName,
    // etc.) - a plain `$set: { medical: {...} }` replaces the WHOLE
    // sub-document, silently wiping every medical field not included in
    // this particular request (e.g. the Health tab's allergy/doctor detail
    // getting erased just because the Edit Profile form only sent
    // bloodGroup/specialNeedsDetail). Flatten it into dot-notation `$set`
    // keys instead so each provided field merges in without touching the
    // rest of the sub-document.
    const { medical, ...rest } = dto as any;
    const setDoc: Record<string, any> = { ...rest };
    if (medical && typeof medical === 'object') {
      for (const [key, value] of Object.entries(medical)) {
        if (value !== undefined) setDoc[`medical.${key}`] = value;
      }
    }

    // A roll-number edit (e.g. from Student 360) only sends currentRollNumber,
    // not grade/section - fall back to the student's own current class so the
    // duplicate check still runs against the right roster even when grade/
    // section aren't part of this particular update.
    if (setDoc.currentRollNumber !== undefined) {
      const existing = await this.studentModel.findOne({ _id: id, schoolSlug }).select('currentGrade currentSection currentAcademicYear').lean();
      if (!existing) throw new NotFoundException('Student not found');
      await this.assertRollNumberAvailable(
        schoolSlug,
        setDoc.currentGrade ?? (existing as any).currentGrade,
        setDoc.currentSection ?? (existing as any).currentSection,
        setDoc.currentAcademicYear ?? (existing as any).currentAcademicYear,
        setDoc.currentRollNumber,
        id,
      );
    }
    // Student Profile's own "Add/Edit Guardian" flow saves via this
    // generic PUT rather than the guardian-specific POST /guardians
    // endpoint, so it never went through addGuardianToStudent's
    // duplicate-phone guard - this was the second, unguarded write path
    // that let the same guardian get linked to the same student multiple
    // times over. Run the whole array through the same dedupe logic the
    // cleanup pass uses whenever guardians is part of this update, so a
    // duplicate can never be persisted here either, no matter how the
    // array was built client-side. Only touches this student's own array,
    // never a guardian's link to a different child.
    if (Array.isArray(setDoc.guardians)) {
      // Normalize each guardian's phone to the same canonical form
      // addGuardianToStudent uses (see phone.util.ts), so a guardian
      // edited via this generic form is just as reachable from the parent
      // app's WhatsApp login as one added via the dedicated endpoint.
      setDoc.guardians = dedupeGuardians(
        setDoc.guardians.map((g: any) => ({ ...g, phone: normalizePhone(g?.phone) || undefined })),
      );
    }
    const student = await this.studentModel.findOneAndUpdate(
      { _id: id, schoolSlug }, { $set: setDoc }, { new: true },
    );
    if (!student) throw new NotFoundException('Student not found');
    return student;
  }

  /** Bulk status change - suspend/withdraw/graduate/transfer multiple
   * students at once. This is the safe, reversible, no-data-loss action -
   * the right default for almost every real case, unlike a hard delete. */
  async bulkUpdateStatus(schoolSlug: string, studentIds: string[], status: string, leftDate?: string, leftReason?: string) {
    if (!studentIds?.length) throw new BadRequestException('studentIds is required');
    const validStatuses = ['active', 'inactive', 'graduated', 'transferred', 'expelled', 'on_leave', 'academic_gap'];
    if (!validStatuses.includes(status)) throw new BadRequestException(`Invalid status - must be one of: ${validStatuses.join(', ')}`);

    const set: any = { status };
    if (leftDate) set.leftDate = new Date(leftDate);
    if (leftReason) set.leftReason = leftReason;

    const result = await this.studentModel.updateMany(
      { _id: { $in: studentIds }, schoolSlug },
      { $set: set },
    );
    return { matched: result.matchedCount, updated: result.modifiedCount, status };
  }

  /** Real hard delete - genuinely removes the record, not a status change.
   * Only intended for actual mistakes (duplicates, test entries) - blocks
   * itself if the student has any real recorded activity across
   * attendance, fees, behaviour, or results, since deleting a student with
   * real history would silently destroy that data across roughly 20
   * dependent collections. Status change (bulkUpdateStatus /
   * updateStudent with status) is the correct action for every other case. */
  async deleteStudent(id: string, schoolSlug: string) {
    const student = await this.studentModel.findOne({ _id: id, schoolSlug });
    if (!student) throw new NotFoundException('Student not found');

    const [attendanceCount, feeCount, behaviourCount, resultCount] = await Promise.all([
      this.attendanceModel.countDocuments({ studentId: id }),
      this.feeModel.countDocuments({ studentId: id }),
      this.behaviourModel.countDocuments({ studentId: id }),
      this.resultModel.countDocuments({ studentId: id }),
    ]);
    const totalActivity = attendanceCount + feeCount + behaviourCount + resultCount;
    if (totalActivity > 0) {
      const details = [
        attendanceCount > 0 ? `${attendanceCount} attendance record(s)` : null,
        feeCount > 0 ? `${feeCount} fee record(s)` : null,
        behaviourCount > 0 ? `${behaviourCount} behaviour record(s)` : null,
        resultCount > 0 ? `${resultCount} result record(s)` : null,
      ].filter(Boolean).join(', ');
      throw new BadRequestException(
        `Cannot delete - this student has real recorded activity (${details}). Use "Mark as Withdrawn" instead, which keeps their history intact.`,
      );
    }

    await this.studentModel.deleteOne({ _id: id, schoolSlug });
    if ((student as any).familyId) {
      await this.familyModel.updateOne({ _id: (student as any).familyId }, { $pull: { studentIds: student._id } });
    }
    return { deleted: true };
  }

  async bulkAssignCampus(schoolSlug: string, campusId: string, grade?: string, section?: string) {
    if (!campusId) throw new BadRequestException('campusId is required');
    const filter: any = {
      schoolSlug,
      $or: [{ campusId: { $exists: false } }, { campusId: null }, { campusId: '' }],
    };
    if (grade) filter.currentGrade = grade;
    if (section) filter.currentSection = section;
    const result = await this.studentModel.updateMany(filter, { $set: { campusId } });
    return { matched: result.matchedCount, updated: result.modifiedCount };
  }

  /** Bulk class/section assignment — the fast path for a school with many
   * students needing their class/section set or corrected at once (e.g.
   * after a filter-data cleanup, or a batch of new enrollments that never
   * got assigned). Selects by studentIds (from the Student Directory's
   * checkboxes), and writes the EXACT grade/section strings from the
   * Institution Setup master (not free text) — the one entry point for
   * this field that can't drift, unlike CSV import or a raw API call. */
  /** Throws unless `grade`/`section` are real, active entries in the
   * school's Institution Setup Grade/Section master - shared by every
   * bulk action that lets an admin type/pick a class, so none of them can
   * reintroduce the free-text currentGrade/currentSection drift that
   * getDistinctGradesSections had to be fixed for. */
  private async validateGradeSection(schoolSlug: string, grade: string, section?: string) {
    const matchedGrade = await this.gradeModel.findOne({ schoolSlug, name: grade, isActive: true }).lean();
    if (!matchedGrade) throw new BadRequestException(`"${grade}" is not a class defined in Institution Setup → Classes & Sections`);
    if (section) {
      const hasSection = (matchedGrade.sections || []).some((s: any) => s.isActive !== false && s.name === section);
      if (!hasSection) throw new BadRequestException(`"${section}" is not a section of "${grade}" in Institution Setup → Classes & Sections`);
    }
  }

  async bulkAssignClassSection(schoolSlug: string, studentIds: string[], grade: string, section?: string) {
    if (!studentIds?.length) throw new BadRequestException('studentIds is required');
    if (!grade) throw new BadRequestException('grade is required');

    await this.validateGradeSection(schoolSlug, grade, section);

    const set: any = { currentGrade: grade };
    if (section) set.currentSection = section;
    const result = await this.studentModel.updateMany(
      { _id: { $in: studentIds }, schoolSlug },
      { $set: set },
    );
    return { matched: result.matchedCount, updated: result.modifiedCount, grade, section };
  }

  /** Bulk program switch - the fast path for moving a whole Early Years
   * cohort (PreK/KG) into K-12 at the start of a new academic year, in one
   * action instead of editing Student 360 -> Academic one child at a
   * time. Reassigning grade/section is optional here (an admin may want
   * to flip programType first and assign classes separately via
   * bulkAssignClassSection), but when given, is validated against the
   * same Grade/Section master.
   *
   * Does NOT touch any ECE module data (care records, development
   * profiles, portfolio entries, observations) - those stay keyed by
   * studentId and remain fully accessible by record. They simply stop
   * appearing on ECE rosters/dashboards once programType != 'early-years',
   * since those read live off this same field (ece.service.ts). The
   * frontend surfaces that as a one-time warning before this is applied. */
  async bulkSwitchProgram(schoolSlug: string, studentIds: string[], programType: string, grade?: string, section?: string) {
    if (!studentIds?.length) throw new BadRequestException('studentIds is required');
    if (!['k12', 'early-years'].includes(programType)) throw new BadRequestException("programType must be 'k12' or 'early-years'");
    if (grade) await this.validateGradeSection(schoolSlug, grade, section);

    const set: any = { programType };
    if (grade) set.currentGrade = grade;
    if (grade && section) set.currentSection = section;
    const result = await this.studentModel.updateMany(
      { _id: { $in: studentIds }, schoolSlug },
      { $set: set },
    );
    return { matched: result.matchedCount, updated: result.modifiedCount, programType, grade, section };
  }

  private static readonly NAME_CASE_STYLES = ['upper', 'title'] as const;

  private applyNameCase(value: string, style: 'upper' | 'title'): string {
    if (style === 'upper') return value.toUpperCase();
    // Title Case - capitalizes the first letter after a space, hyphen or
    // apostrophe (so "muhammad ali", "ali-raza" and "o'brien" all come out
    // as "Muhammad Ali", "Ali-Raza", "O'Brien"), lowercasing everything
    // else first so "MUHAMMAD ALI" and "mUHAMMAD aLI" both normalize the
    // same way instead of only ever handling one direction of fix.
    return value.toLowerCase().replace(/(^|[\s'-])\S/g, (c) => c.toUpperCase());
  }

  /** Bulk name-case cleanup - the fast path for fixing a batch of student
   * records entered in inconsistent casing (ALL CAPS from a CSV import,
   * all-lowercase, etc.) without opening Student 360 for each child.
   * firstNameCase/lastNameCase are independent and both optional, so an
   * admin can fix just one field, or apply a different style to each
   * (e.g. Title Case for firstName, leave lastName untouched). */
  async bulkFixNameCase(schoolSlug: string, studentIds: string[], firstNameCase?: string, lastNameCase?: string) {
    if (!studentIds?.length) throw new BadRequestException('studentIds is required');
    if (!firstNameCase && !lastNameCase) throw new BadRequestException('Pick a case style for at least one of First Name or Last Name');
    for (const style of [firstNameCase, lastNameCase]) {
      if (style && !StudentsService.NAME_CASE_STYLES.includes(style as any)) {
        throw new BadRequestException(`Invalid case style "${style}" - must be 'upper' or 'title'`);
      }
    }

    const students = await this.studentModel.find({ _id: { $in: studentIds }, schoolSlug }).select('firstName lastName').lean();
    const ops = students
      .map((s: any) => {
        const set: any = {};
        if (firstNameCase && s.firstName) {
          const next = this.applyNameCase(s.firstName, firstNameCase as 'upper' | 'title');
          if (next !== s.firstName) set.firstName = next;
        }
        if (lastNameCase && s.lastName) {
          const next = this.applyNameCase(s.lastName, lastNameCase as 'upper' | 'title');
          if (next !== s.lastName) set.lastName = next;
        }
        return Object.keys(set).length ? { updateOne: { filter: { _id: s._id }, update: { $set: set } } } : null;
      })
      .filter(Boolean) as any[];

    if (ops.length === 0) return { matched: students.length, updated: 0 };
    const result = await this.studentModel.bulkWrite(ops);
    return { matched: students.length, updated: result.modifiedCount ?? ops.length };
  }

  async uploadPhoto(id: string, schoolSlug: string, file: Express.Multer.File) {
    const { url } = await this.uploadService.uploadFile(file, 'student-photos', schoolSlug);
    const student = await this.studentModel.findOneAndUpdate(
      { _id: id, schoolSlug }, { $set: { photo: url } }, { new: true },
    );
    if (!student) throw new NotFoundException('Student not found');
    return { photoUrl: url };
  }

  // Field groups + labels available for the Print Profile PDF report.
  // Keep in sync with the frontend's field-selection checklist.
  private readonly PDF_FIELD_GROUPS: Record<string, { label: string; fields: Record<string, string> }> = {
    personal: {
      label: 'Personal Information',
      fields: {
        firstName: 'First Name', lastName: 'Last Name', dateOfBirth: 'Date of Birth',
        gender: 'Gender', nationality: 'Nationality', religion: 'Religion', arabicName: 'Arabic Name',
        grNo: 'GR No', dateOfBirthInWords: 'Date of Birth (in words)',
      },
    },
    contact: {
      label: 'Contact Information',
      fields: {
        personalEmail: 'Email', personalPhone: 'Phone',
        address: 'Address', town: 'Town', city: 'City', province: 'Province',
      },
    },
    academic: {
      label: 'Academic Information',
      fields: {
        currentGrade: 'Grade', currentSection: 'Section', currentRollNumber: 'Class Roll No',
        currentAcademicYear: 'Academic Year', houseGroup: 'House Group',
      },
    },
    admission: {
      label: 'Admission Information',
      fields: {
        admissionNumber: 'Admission Number', admissionDate: 'Admission Date',
        reAdmissionDate: 'Re-Admission Date', previousSchool: 'Previous School',
      },
    },
    emergency: {
      label: 'Emergency Contact',
      fields: {
        emergencyContactName: 'Name', emergencyContactRelation: 'Relation', emergencyContactPhone: 'Phone',
      },
    },
    tutor: {
      label: 'Tutor Information',
      fields: {
        tutorName: 'Name', tutorPhone: 'Phone',
      },
    },
    status: {
      label: 'Status',
      fields: {
        status: 'Status', scholarshipHolder: 'Scholarship Holder', specialNeeds: 'Special Needs',
      },
    },
  };

  private async fetchImageBytes(url: string): Promise<{ bytes: ArrayBuffer; isPng: boolean } | null> {
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const bytes = await res.arrayBuffer();
      const isPng = url.toLowerCase().includes('.png') || res.headers.get('content-type')?.includes('png');
      return { bytes, isPng: !!isPng };
    } catch {
      return null;
    }
  }

  async generateProfilePdf(id: string, schoolSlug: string, selectedFields: string[], institutionIdOverride?: string): Promise<Buffer> {
    const student: any = await this.studentModel.findOne({ _id: id, schoolSlug }).lean();
    if (!student) throw new NotFoundException('Student not found');
    const school: any = await this.schoolModel.findOne({ slug: schoolSlug }).lean();

    // The real bug this resolves: School.logo is one single, school-wide
    // logo, but a multi-campus school can have multiple separately-
    // branded GroupInstitution records (Campus.institutionId), each with
    // its own real logoUrl. Using the generic school-wide logo for every
    // student regardless of which campus/institution they actually
    // belong to is what caused a student's report to print with a
    // completely different institution's logo. Traces the student's own
    // campus to find their real institution's logo; institutionIdOverride
    // lets the caller explicitly choose one instead (the "select
    // institution before printing" option), for schools where this link
    // isn't set up correctly yet or where an admin wants a specific one.
    let institutionName: string | undefined;
    let institutionLogo: string | undefined;
    if (institutionIdOverride) {
      const inst: any = await this.institutionModel.findOne({ _id: institutionIdOverride, schoolSlug }).lean();
      institutionName = inst?.name;
      institutionLogo = inst?.logoUrl;
    } else if (student.campusId) {
      const campus: any = await this.campusModel.findOne({ _id: student.campusId, schoolSlug }).lean();
      if (campus?.institutionId) {
        const inst: any = await this.institutionModel.findOne({ _id: campus.institutionId, schoolSlug }).lean();
        institutionName = inst?.name;
        institutionLogo = inst?.logoUrl;
      }
    }
    const effectiveSchoolName = institutionName || school?.name;
    const effectiveLogo = institutionLogo || school?.logo;

    const selected = new Set(selectedFields || []);
    const includePhoto = selected.has('photo');
    const includeGuardians = selected.has('guardians');

    const pdfDoc = await PDFDocument.create();
    pdfDoc.registerFontkit(fontkit);
    let page = pdfDoc.addPage([595, 842]); // A4
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    // Standard fonts (Helvetica) only support WinAnsi encoding - any
    // non-Latin text (Arabic names being the known, real case that
    // crashed this report before) throws when drawn with them. Rather
    // than trying to predict every character this could ever fail on,
    // drawTextSafe below tries the requested font first and only falls
    // back to this real, verified Arabic-capable font if that actually
    // throws - covers arabicName specifically and any other field or
    // guardian name that happens to contain non-Latin script.
    const arabicFontBytes = fs.readFileSync(
      require.resolve('@fontsource/noto-sans-arabic/files/noto-sans-arabic-arabic-400-normal.woff2'),
    );
    const arabicFont = await pdfDoc.embedFont(arabicFontBytes);
    const drawTextSafe = (targetPage: any, text: string, opts: any) => {
      try {
        targetPage.drawText(text, opts);
      } catch {
        targetPage.drawText(text, { ...opts, font: arabicFont });
      }
    };
    const navy = rgb(0.047, 0.267, 0.486);   // #0C447C
    const amber = rgb(0.937, 0.624, 0.153);  // #EF9F27
    const grayText = rgb(0.4, 0.4, 0.4);
    const black = rgb(0.1, 0.1, 0.1);

    const margin = 45;
    let y = 842 - margin;
    const pageWidth = 595;

    const ensureSpace = (needed: number) => {
      if (y - needed < margin) {
        page = pdfDoc.addPage([595, 842]);
        y = 842 - margin;
      }
    };

    // fetchImageBytes is now a shared private class method (see below) -
    // used here and in generateGrRegisterPdf, both of which need to embed
    // a school/institution logo.

    // ── Header banner ──
    const bannerHeight = 95;
    page.drawRectangle({ x: 0, y: y - (bannerHeight - 25), width: pageWidth, height: bannerHeight, color: navy });
    const bannerTop = y + 25;
    const bannerBottom = y - (bannerHeight - 25);
    const bannerCenterY = (bannerTop + bannerBottom) / 2;

    let textStartX = margin;
    if (effectiveLogo) {
      const img = await this.fetchImageBytes(effectiveLogo);
      if (img) {
        try {
          const embedded = img.isPng ? await pdfDoc.embedPng(img.bytes) : await pdfDoc.embedJpg(img.bytes);
          // Constrain BOTH dimensions (not just height) so a wide/landscape
          // logo can't stretch far enough to collide with the title text —
          // scale by whichever limit is hit first, keeping aspect ratio.
          const maxLogoH = 52;
          const maxLogoW = 100;
          const ratio = embedded.width / embedded.height;
          let logoW = maxLogoW;
          let logoH = logoW / ratio;
          if (logoH > maxLogoH) { logoH = maxLogoH; logoW = logoH * ratio; }
          const logoX = margin;
          const logoY = bannerCenterY - logoH / 2;
          // Subtle white card behind the logo — most school logos are
          // designed for a light background, so dropping them directly
          // onto navy can look muddy or let a white-background PNG show
          // an ugly rectangle. A small padded white card fixes both.
          const pad = 6;
          page.drawRectangle({
            x: logoX - pad, y: logoY - pad, width: logoW + pad * 2, height: logoH + pad * 2,
            color: rgb(1, 1, 1), borderColor: rgb(0.85, 0.85, 0.85), borderWidth: 0.5,
          });
          page.drawImage(embedded, { x: logoX, y: logoY, width: logoW, height: logoH });
          textStartX = logoX + logoW + pad * 2 + 18; // dynamic gap based on actual rendered width
        } catch { /* corrupt/unsupported image — fall through to text-only header */ }
      }
    }

    const schoolName = effectiveSchoolName || 'School';
    // Shrink the school name if it's long enough to risk crowding the page edge
    const nameSize = schoolName.length > 38 ? 15 : 17;
    page.drawText(schoolName, {
      x: textStartX, y: bannerCenterY + 6, size: nameSize, font: bold, color: rgb(1, 1, 1),
      maxWidth: pageWidth - textStartX - margin,
    });
    page.drawText('STUDENT PROFILE REPORT', {
      x: textStartX, y: bannerCenterY - 14, size: 9, font: bold, color: rgb(0.75, 0.82, 0.93),
    });
    y = bannerBottom - 40;

    // ── Student name + photo ──
    const hasPhoto = includePhoto && student.photo;
    const nameBlockWidth = hasPhoto ? pageWidth - margin * 2 - 90 : pageWidth - margin * 2;
    if (hasPhoto) {
      const img = await this.fetchImageBytes(student.photo);
      if (img) {
        try {
          const embedded = img.isPng ? await pdfDoc.embedPng(img.bytes) : await pdfDoc.embedJpg(img.bytes);
          const size = 72;
          const photoX = pageWidth - margin - size;
          const photoY = y - size + 30;
          // Bordered frame so the photo reads as an intentional portrait
          // slot regardless of the source image's own aspect ratio/content.
          page.drawRectangle({
            x: photoX - 3, y: photoY - 3, width: size + 6, height: size + 6,
            color: rgb(1, 1, 1), borderColor: rgb(0.8, 0.8, 0.8), borderWidth: 1,
          });
          page.drawImage(embedded, { x: photoX, y: photoY, width: size, height: size });
        } catch { /* skip if the image can't be embedded */ }
      }
    }

    drawTextSafe(page, `${student.firstName || ''} ${student.lastName || ''}`.trim(), {
      x: margin, y, size: 21, font: bold, color: black, maxWidth: nameBlockWidth,
    });
    y -= 20;
    page.drawText(`Student ID: ${student.studentId || '—'}`, { x: margin, y, size: 10, font, color: grayText });
    y -= 22;
    page.drawLine({ start: { x: margin, y }, end: { x: pageWidth - margin, y }, thickness: 1, color: rgb(0.85, 0.85, 0.85) });
    y -= 22;

    const fmtValue = (v: any): string => {
      if (v === undefined || v === null || v === '') return '—';
      if (typeof v === 'boolean') return v ? 'Yes' : 'No';
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      return String(v);
    };


    // ── Field group sections ──
    for (const groupKey of Object.keys(this.PDF_FIELD_GROUPS)) {
      const group = this.PDF_FIELD_GROUPS[groupKey];
      const fieldsInGroup = Object.keys(group.fields).filter(f => selected.has(f));
      if (fieldsInGroup.length === 0) continue;

      ensureSpace(40 + fieldsInGroup.length * 22);
      page.drawRectangle({ x: margin, y: y - 8, width: pageWidth - margin * 2, height: 26, color: rgb(0.96, 0.97, 0.98) });
      page.drawRectangle({ x: margin, y: y - 8, width: 4, height: 26, color: amber });
      page.drawText(group.label.toUpperCase(), { x: margin + 14, y, size: 10.5, font: bold, color: navy });
      y -= 34;

      fieldsInGroup.forEach((fieldKey, idx) => {
        ensureSpace(22);
        if (idx % 2 === 1) {
          page.drawRectangle({ x: margin, y: y - 5, width: pageWidth - margin * 2, height: 21, color: rgb(0.985, 0.985, 0.985) });
        }
        page.drawText(`${group.fields[fieldKey]}`, { x: margin + 14, y, size: 9.5, font: bold, color: rgb(0.35, 0.35, 0.35) });
        let value = student[fieldKey];
        if (fieldKey === 'dateOfBirth' || fieldKey === 'admissionDate' || fieldKey === 'reAdmissionDate') value = fmtValue(value ? new Date(value) : null);
        else value = fmtValue(value);
        drawTextSafe(page, value, { x: margin + 175, y, size: 10, font, color: black });
        y -= 22;
      });
      y -= 12;
    }

    // ── Guardians ──
    if (includeGuardians && Array.isArray(student.guardians) && student.guardians.length > 0) {
      ensureSpace(40 + student.guardians.length * 22);
      page.drawRectangle({ x: margin, y: y - 8, width: pageWidth - margin * 2, height: 26, color: rgb(0.96, 0.97, 0.98) });
      page.drawRectangle({ x: margin, y: y - 8, width: 4, height: 26, color: amber });
      page.drawText('GUARDIAN INFORMATION', { x: margin + 14, y, size: 10.5, font: bold, color: navy });
      y -= 34;
      student.guardians.forEach((g: any, idx: number) => {
        ensureSpace(22);
        if (idx % 2 === 1) {
          page.drawRectangle({ x: margin, y: y - 5, width: pageWidth - margin * 2, height: 21, color: rgb(0.985, 0.985, 0.985) });
        }
        const line = `${g.name || '—'} (${g.relation || '—'}) — ${g.phone || '—'}${g.email ? ' · ' + g.email : ''}`;
        drawTextSafe(page, line, { x: margin + 14, y, size: 10, font, color: black });
        y -= 22;
      });
      y -= 12;
    }

    // ── Footer ──
    const pages = pdfDoc.getPages();
    pages.forEach((p, i) => {
      p.drawText(`Generated ${new Date().toISOString().slice(0, 10)} · Page ${i + 1} of ${pages.length}`, {
        x: margin, y: 25, size: 8, font, color: grayText,
      });
    });

    const bytes = await pdfDoc.save();
    return Buffer.from(bytes);
  }

  // ============================================================
  // STUDENT LIST REPORT (PDF) — filtered, multi-column, class/section/status
  // ============================================================
  private calculateAge(dob: Date, asOf: Date): string {
    let years = asOf.getFullYear() - dob.getFullYear();
    let months = asOf.getMonth() - dob.getMonth();
    if (asOf.getDate() < dob.getDate()) months--;
    if (months < 0) { years--; months += 12; }
    return `${years}y ${months}m`;
  }

  // Same exact-diff shape as calculateAge above, but driven by
  // admissionDate rather than dateOfBirth - "how long has this student
  // actually been enrolled," not their physical age. Measured to the
  // student's own leftDate if they've already left (so a graduated/
  // transferred student's tenure doesn't keep silently growing after
  // they're gone), otherwise to `asOf` (today). Falls back to
  // reAdmissionDate when later than admissionDate - a student who left
  // and came back has their CURRENT stint counted, not their original one.
  private calculateTenureYears(admissionDate: Date, asOf: Date): { years: number; months: number } {
    let years = asOf.getFullYear() - admissionDate.getFullYear();
    let months = asOf.getMonth() - admissionDate.getMonth();
    if (asOf.getDate() < admissionDate.getDate()) months--;
    if (months < 0) { years--; months += 12; }
    return { years: Math.max(0, years), months: Math.max(0, months) };
  }

  private tenureBucketFor(years: number): string {
    if (years < 1) return 'Less than 1 year';
    if (years <= 2) return '1-2 years';
    if (years <= 5) return '3-5 years';
    return '6+ years';
  }

  /** "School Age" report - how long each student has actually been
   * enrolled (NOT their physical age from dateOfBirth, a separate field
   * entirely - see sectionAgeStats/getDashboardStats for that one).
   * Unpaginated by design (same convention as generateStudentListPdf
   * below) - a report needs every matching student, not one page. */
  async getStudentTenureReport(schoolSlug: string, filters: { grade?: string[]; section?: string[]; campusId?: string; status?: string } = {}) {
    const query: any = { schoolSlug };
    if (filters.grade?.length) query.currentGrade = { $in: filters.grade };
    if (filters.section?.length) query.currentSection = { $in: filters.section };
    if (filters.campusId) query.campusId = filters.campusId;
    query.status = filters.status || 'active';

    const students = await this.studentModel.find(query)
      .select('studentId admissionNumber firstName lastName currentGrade currentSection campusId status admissionDate reAdmissionDate leftDate')
      .sort({ currentGrade: 1, currentSection: 1, firstName: 1 })
      .lean();

    const campusIds = [...new Set((students as any[]).map((s: any) => s.campusId).filter(Boolean))];
    const campuses = campusIds.length > 0 ? await this.campusModel.find({ _id: { $in: campusIds } }).select('name').lean() : [];
    const campusNameById = new Map(campuses.map((c: any) => [String(c._id), c.name]));

    const buckets: Record<string, number> = { 'Less than 1 year': 0, '1-2 years': 0, '3-5 years': 0, '6+ years': 0, 'Unknown (no admission date on file)': 0 };
    const rows = (students as any[]).map((s: any) => {
      const effectiveAdmission = s.reAdmissionDate && s.admissionDate && new Date(s.reAdmissionDate) > new Date(s.admissionDate)
        ? s.reAdmissionDate : s.admissionDate;
      if (!effectiveAdmission) {
        buckets['Unknown (no admission date on file)']++;
        return {
          studentId: s.studentId, admissionNumber: s.admissionNumber || '—',
          name: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
          grade: s.currentGrade, section: s.currentSection || '—',
          campus: campusNameById.get(String(s.campusId)) || '—',
          admissionDate: null, tenureYears: null, tenureLabel: '—', bucket: 'Unknown (no admission date on file)',
        };
      }
      const asOf = s.leftDate ? new Date(s.leftDate) : new Date();
      const { years, months } = this.calculateTenureYears(new Date(effectiveAdmission), asOf);
      const bucket = this.tenureBucketFor(years);
      buckets[bucket]++;
      return {
        studentId: s.studentId, admissionNumber: s.admissionNumber || '—',
        name: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
        grade: s.currentGrade, section: s.currentSection || '—',
        campus: campusNameById.get(String(s.campusId)) || '—',
        admissionDate: effectiveAdmission, tenureYears: years, tenureLabel: `${years}y ${months}m`, bucket,
      };
    });

    return { rows, buckets, total: rows.length };
  }

  async generateStudentListPdf(
    schoolSlug: string,
    filters: { grades?: string[]; sections?: string[]; statuses?: string[] },
  ): Promise<Buffer> {
    const query: any = { schoolSlug };
    if (filters.grades?.length) query.currentGrade = { $in: filters.grades };
    if (filters.sections?.length) query.currentSection = { $in: filters.sections };
    if (filters.statuses?.length) query.status = { $in: filters.statuses };

    const students: any[] = await this.studentModel.find(query)
      .sort({ currentGrade: 1, currentSection: 1, firstName: 1 }).lean();
    const school: any = await this.schoolModel.findOne({ slug: schoolSlug }).lean();

    const pdfDoc = await PDFDocument.create();
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const navy = rgb(0.047, 0.267, 0.486);
    const black = rgb(0.1, 0.1, 0.1);
    const grayText = rgb(0.4, 0.4, 0.4);

    // Landscape A4 — 7 wide columns (2 of them compound: father/mother each
    // carry name+phone+CNIC on 3 lines) don't fit a portrait page sensibly.
    const pageWidth = 842, pageHeight = 595;
    const margin = 30;
    const printDate = new Date();

    const cols = [
      { key: 'gr', label: 'GR No.', width: 60 },
      { key: 'name', label: 'Student Name', width: 100 },
      { key: 'father', label: 'Father (Name / Phone / CNIC)', width: 150 },
      { key: 'mother', label: 'Mother (Name / Phone / CNIC)', width: 150 },
      { key: 'age', label: 'Age', width: 45 },
      { key: 'bform', label: 'B-Form No.', width: 90 },
      { key: 'address', label: 'Address', width: 195 },
    ];
    const tableWidth = cols.reduce((s, c) => s + c.width, 0);

    let page = pdfDoc.addPage([pageWidth, pageHeight]);
    let y = pageHeight - margin;

    const drawHeader = () => {
      page.drawRectangle({ x: 0, y: y - 45, width: pageWidth, height: 60, color: navy });
      page.drawText(school?.name || 'School', { x: margin, y: y - 20, size: 15, font: bold, color: rgb(1, 1, 1) });
      const filterDesc = [
        filters.grades?.length ? `Grades: ${filters.grades.join(', ')}` : 'All Grades',
        filters.sections?.length ? `Sections: ${filters.sections.join(', ')}` : 'All Sections',
        filters.statuses?.length ? `Status: ${filters.statuses.join(', ')}` : 'All Statuses',
      ].join(' · ');
      page.drawText(`Student List Report — ${filterDesc}`, { x: margin, y: y - 36, size: 8.5, font, color: rgb(0.8, 0.85, 0.95) });
      y -= 70;

      // Table header row
      page.drawRectangle({ x: margin, y: y - 6, width: tableWidth, height: 20, color: rgb(0.93, 0.94, 0.96) });
      let x = margin;
      cols.forEach(c => {
        page.drawText(c.label, { x: x + 4, y: y, size: 7.5, font: bold, color: navy, maxWidth: c.width - 8 });
        x += c.width;
      });
      y -= 22;
    };

    drawHeader();

    const ensureRowSpace = (needed: number) => {
      if (y - needed < margin + 20) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
        drawHeader();
      }
    };

    students.forEach((s, idx) => {
      const father = (s.guardians || []).find((g: any) => g.relation === 'father');
      const mother = (s.guardians || []).find((g: any) => g.relation === 'mother');
      const age = s.dateOfBirth ? this.calculateAge(new Date(s.dateOfBirth), printDate) : '—';

      const fatherLines = [father?.name || '—', father?.phone || '—', father?.cnic || '—'];
      const motherLines = [mother?.name || '—', mother?.phone || '—', mother?.cnic || '—'];
      const rowHeight = 34; // 3 lines for father/mother columns

      ensureRowSpace(rowHeight);
      if (idx % 2 === 1) {
        page.drawRectangle({ x: margin, y: y - rowHeight + 8, width: tableWidth, height: rowHeight, color: rgb(0.98, 0.98, 0.98) });
      }

      let x = margin;
      const topY = y - 2;
      page.drawText(s.admissionNumber || '—', { x: x + 4, y: topY, size: 7.5, font, color: black, maxWidth: cols[0].width - 8 }); x += cols[0].width;
      page.drawText(`${s.firstName || ''} ${s.lastName || ''}`.trim(), { x: x + 4, y: topY, size: 7.5, font, color: black, maxWidth: cols[1].width - 8 }); x += cols[1].width;
      fatherLines.forEach((line, i) => page.drawText(line, { x: x + 4, y: topY - i * 11, size: 7, font, color: black, maxWidth: cols[2].width - 8 })); x += cols[2].width;
      motherLines.forEach((line, i) => page.drawText(line, { x: x + 4, y: topY - i * 11, size: 7, font, color: black, maxWidth: cols[3].width - 8 })); x += cols[3].width;
      page.drawText(age, { x: x + 4, y: topY, size: 7.5, font, color: black }); x += cols[4].width;
      page.drawText(s.bForm || '—', { x: x + 4, y: topY, size: 7.5, font, color: black, maxWidth: cols[5].width - 8 }); x += cols[5].width;
      page.drawText(s.address || '—', { x: x + 4, y: topY, size: 7, font, color: black, maxWidth: cols[6].width - 8 });

      y -= rowHeight;
    });

    if (students.length === 0) {
      page.drawText('No students match the selected filters.', { x: margin, y, size: 10, font, color: grayText });
    }

    const pages = pdfDoc.getPages();
    pages.forEach((p, i) => {
      p.drawText(`Print Date: ${printDate.toISOString().slice(0, 10)} · Total: ${students.length} · Page ${i + 1} of ${pages.length}`, {
        x: margin, y: 15, size: 7.5, font, color: grayText,
      });
    });

    const bytes = await pdfDoc.save();
    return Buffer.from(bytes);
  }

  // Known early-years stages get an explicit priority order, checked
  // before falling back to numeric extraction - a name like "PreK-2"
  // contains a digit but isn't a numbered grade, and would otherwise sort
  // as if it were equivalent to "Grade 2" (confirmed with a direct test
  // before this fix - it landed between Grade 1 and Grade 2 instead of
  // before Kindergarten).
  private static readonly EARLY_YEARS_ORDER = ['pre-nursery', 'prenursery', 'nursery', 'prek', 'pre-k', 'kg', 'kindergarten'];
  private earlyYearsRank(name: string): number {
    const lower = name.toLowerCase().replace(/[\s-]/g, '');
    for (let i = 0; i < StudentsService.EARLY_YEARS_ORDER.length; i++) {
      if (lower.startsWith(StudentsService.EARLY_YEARS_ORDER[i].replace(/[\s-]/g, ''))) return i;
    }
    return -1;
  }
  private naturalGradeSort(a: string, b: string): number {
    const rankA = this.earlyYearsRank(a), rankB = this.earlyYearsRank(b);
    if (rankA !== -1 && rankB !== -1) return rankA - rankB;
    if (rankA !== -1 && rankB === -1) return -1;
    if (rankA === -1 && rankB !== -1) return 1;
    const numA = a.match(/\d+/); const numB = b.match(/\d+/);
    if (numA && numB) return parseInt(numA[0]) - parseInt(numB[0]);
    return a.localeCompare(b);
  }

  /** GR Register - a real, formal register listing every currently
   * enrolled student grouped by class (grade + section), with GR No,
   * Family Code, guardian contact details, and per-class + grand total
   * counts (including gender breakdown). Distinct from
   * generateStudentListPdf, which serves a different purpose with a
   * different, more compact column set (age, B-Form, father/mother with
   * CNIC) - this report specifically matches what a GR Register needs to
   * contain, with real formatting rather than a dense, cramped table. */
  async generateGrRegisterPdf(
    schoolSlug: string,
    filters: { grades?: string[]; sections?: string[]; campusId?: string; institutionId?: string },
  ): Promise<Buffer> {
    const query: any = { schoolSlug, status: 'active' };
    if (filters.grades?.length) query.currentGrade = { $in: filters.grades };
    if (filters.sections?.length) query.currentSection = { $in: filters.sections };
    if (filters.campusId) query.campusId = filters.campusId;

    const students: any[] = await this.studentModel.find(query).lean();
    const school: any = await this.schoolModel.findOne({ slug: schoolSlug }).lean();

    // Same institution-aware logo tracing as generateProfilePdf - a GR
    // Register is just as much a school-branded printed document. A
    // register can span multiple campuses if unfiltered, so there's no
    // single "the student's campus" to trace here - relies on an
    // explicit campusId/institutionId filter instead, falling back to
    // the school-wide logo if neither is given.
    let institutionName: string | undefined;
    let institutionLogo: string | undefined;
    if (filters.institutionId) {
      const inst: any = await this.institutionModel.findOne({ _id: filters.institutionId, schoolSlug }).lean();
      institutionName = inst?.name; institutionLogo = inst?.logoUrl;
    } else if (filters.campusId) {
      const campus: any = await this.campusModel.findOne({ _id: filters.campusId, schoolSlug }).lean();
      if (campus?.institutionId) {
        const inst: any = await this.institutionModel.findOne({ _id: campus.institutionId, schoolSlug }).lean();
        institutionName = inst?.name; institutionLogo = inst?.logoUrl;
      }
    }
    const effectiveName = institutionName || school?.name || 'School';
    const effectiveLogo = institutionLogo || school?.logo;

    // Group by "Grade - Section" (e.g. "Grade 3 - Girls"), sorted
    // naturally by grade number then section name.
    const groups = new Map<string, any[]>();
    for (const s of students) {
      const key = `${s.currentGrade || 'Unassigned'}${s.currentSection ? ` - ${s.currentSection}` : ''}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(s);
    }
    const sortedGroupKeys = Array.from(groups.keys()).sort((a, b) => {
      const gradeA = a.split(' - ')[0], gradeB = b.split(' - ')[0];
      const gradeCmp = this.naturalGradeSort(gradeA, gradeB);
      return gradeCmp !== 0 ? gradeCmp : a.localeCompare(b);
    });

    const fmtDate = (d: any) => d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }).replace(/ /g, '-') : '—';
    const genderCounts = (list: any[]) => ({
      m: list.filter(s => s.gender === 'male').length,
      f: list.filter(s => s.gender === 'female').length,
    });

    const pdfDoc = await PDFDocument.create();
    pdfDoc.registerFontkit(fontkit);
    const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
    const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const arabicFontBytes = fs.readFileSync(
      require.resolve('@fontsource/noto-sans-arabic/files/noto-sans-arabic-arabic-400-normal.woff2'),
    );
    const arabicFont = await pdfDoc.embedFont(arabicFontBytes);
    const drawTextSafe = (targetPage: any, text: string, opts: any) => {
      try { targetPage.drawText(text, opts); } catch { targetPage.drawText(text, { ...opts, font: arabicFont }); }
    };

    // pdf-lib's own `maxWidth` option on drawText DOES auto-wrap long
    // text, but it never reports back how many lines it produced - this
    // table's row height was a fixed 20pt regardless, so any address (or
    // other long field) that wrapped to 2+ lines via pdf-lib's own
    // wrapping bled straight past that fixed boundary and overlapped the
    // next row's text (reported as "address is overwriting"). wrapLines
    // (via wrapTextLines above) wraps ourselves first so the real line
    // count is known up front, and the row height can grow to fit it.
    const wrapLines = (text: string, f: any, size: number, maxWidth: number): string[] =>
      wrapTextLines(text, size, maxWidth, (t, s) => { try { return f.widthOfTextAtSize(t, s); } catch { return arabicFont.widthOfTextAtSize(t, s); } });
    const drawLines = (targetPage: any, lines: string[], opts: any, lineHeight: number) => {
      lines.forEach((line, i) => drawTextSafe(targetPage, line, { ...opts, y: opts.y - i * lineHeight }));
    };

    const navy = rgb(0.047, 0.267, 0.486);
    const amber = rgb(0.937, 0.624, 0.153);
    const black = rgb(0.1, 0.1, 0.1);
    const grayText = rgb(0.45, 0.45, 0.45);
    const lightBg = rgb(0.965, 0.97, 0.98);

    const pageWidth = 842, pageHeight = 595; // landscape A4
    const margin = 28;
    const printDate = new Date();

    const cols = [
      { key: 'grNo', label: 'GR #', width: 50 },
      { key: 'admissionNumber', label: 'Admission #', width: 60 },
      { key: 'familyCode', label: 'F.Code', width: 40 },
      { key: 'name', label: 'Student Name', width: 140 },
      { key: 'father', label: 'Father Name', width: 120 },
      { key: 'contact', label: 'Contact Details', width: 120 },
      { key: 'dob', label: 'DOB', width: 68 },
      { key: 'doa', label: 'DOA', width: 68 },
      { key: 'address', label: 'Address', width: 120 },
    ];
    const tableWidth = cols.reduce((s, c) => s + c.width, 0);

    let page = pdfDoc.addPage([pageWidth, pageHeight]);
    let y = pageHeight - margin;

    const drawPageHeader = async (isFirstPage: boolean) => {
      if (isFirstPage) {
        page.drawRectangle({ x: 0, y: y - 46, width: pageWidth, height: 60, color: navy });
        let textStartX = margin;
        if (effectiveLogo) {
          const img = await this.fetchImageBytes(effectiveLogo);
          if (img) {
            try {
              const embedded = img.isPng ? await pdfDoc.embedPng(img.bytes) : await pdfDoc.embedJpg(img.bytes);
              const maxLogoH = 42, maxLogoW = 80;
              const ratio = embedded.width / embedded.height;
              let logoW = maxLogoW, logoH = logoW / ratio;
              if (logoH > maxLogoH) { logoH = maxLogoH; logoW = logoH * ratio; }
              const logoX = margin, logoY = y - 42;
              const pad = 5;
              page.drawRectangle({ x: logoX - pad, y: logoY - pad, width: logoW + pad * 2, height: logoH + pad * 2, color: rgb(1, 1, 1), borderColor: rgb(0.85, 0.85, 0.85), borderWidth: 0.5 });
              page.drawImage(embedded, { x: logoX, y: logoY, width: logoW, height: logoH });
              textStartX = logoX + logoW + pad * 2 + 16;
            } catch { /* corrupt/unsupported image - fall through to text-only header */ }
          }
        }
        drawTextSafe(page, effectiveName, { x: textStartX, y: y - 20, size: 16, font: bold, color: rgb(1, 1, 1), maxWidth: pageWidth - textStartX - margin });
        page.drawText('GENERAL REGISTER (GR)', { x: textStartX, y: y - 38, size: 9, font: bold, color: rgb(0.8, 0.85, 0.95) });
        y -= 68;
      }
    };

    const drawGroupHeader = (groupName: string, count: number) => {
      page.drawRectangle({ x: margin, y: y - 8, width: tableWidth, height: 24, color: amber });
      page.drawText(groupName.toUpperCase(), { x: margin + 10, y: y - 1, size: 10.5, font: bold, color: rgb(1, 1, 1) });
      page.drawText(`${count} student${count === 1 ? '' : 's'}`, { x: margin + tableWidth - 90, y: y - 1, size: 9, font: bold, color: rgb(1, 1, 1) });
      y -= 30;
      page.drawRectangle({ x: margin, y: y - 4, width: tableWidth, height: 18, color: rgb(0.93, 0.94, 0.96) });
      let x = margin;
      cols.forEach(c => { page.drawText(c.label, { x: x + 5, y: y, size: 7.5, font: bold, color: navy, maxWidth: c.width - 10 }); x += c.width; });
      y -= 20;
    };

    const ensureSpace = (needed: number, currentGroup?: string, currentGroupCount?: number) => {
      if (y - needed < margin + 20) {
        page = pdfDoc.addPage([pageWidth, pageHeight]);
        y = pageHeight - margin;
        if (currentGroup) drawGroupHeader(`${currentGroup} (cont'd)`, currentGroupCount || 0);
      }
    };

    await drawPageHeader(true);

    let grandTotal = 0, grandM = 0, grandF = 0;

    sortedGroupKeys.forEach((groupKey) => {
      const groupStudents = groups.get(groupKey)!.sort((a, b) => (a.grNo || '').localeCompare(b.grNo || '') || `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`));
      const { m, f } = genderCounts(groupStudents);
      grandTotal += groupStudents.length; grandM += m; grandF += f;

      ensureSpace(24 + 18 + 24);
      drawGroupHeader(groupKey, groupStudents.length);

      groupStudents.forEach((s, idx) => {
        const father = (s.guardians || []).find((g: any) => g.relation === 'father');
        const contactNumbers = (s.guardians || []).map((g: any) => g.phone).filter(Boolean).join(', ') || '—';

        // Every column that can realistically run long gets wrapped up
        // front, so the row's real height - not a guessed fixed one - is
        // known before anything is drawn or the next row's y is decided.
        const lineHeight = 8.5;
        const nameLines = wrapLines(`${s.firstName || ''} ${s.lastName || ''}`.trim(), bold, 7.5, cols[3].width - 10);
        const fatherLines = wrapLines(father?.name || '—', font, 7.5, cols[4].width - 10);
        const contactLines = wrapLines(contactNumbers, font, 7, cols[5].width - 10);
        const addressLines = wrapLines(s.address || '—', font, 7, cols[8].width - 10);
        const maxLines = Math.max(1, nameLines.length, fatherLines.length, contactLines.length, addressLines.length);
        const rowHeight = Math.max(20, 14 + maxLines * lineHeight);

        ensureSpace(rowHeight, groupKey, groupStudents.length);
        if (idx % 2 === 1) {
          page.drawRectangle({ x: margin, y: y - rowHeight + 6, width: tableWidth, height: rowHeight, color: lightBg });
        }

        let x = margin;
        const rowY = y - 4;
        drawTextSafe(page, s.grNo || '—', { x: x + 5, y: rowY, size: 7.5, font, color: black, maxWidth: cols[0].width - 10 }); x += cols[0].width;
        drawTextSafe(page, s.admissionNumber || '—', { x: x + 5, y: rowY, size: 7.5, font, color: black, maxWidth: cols[1].width - 10 }); x += cols[1].width;
        drawTextSafe(page, s.familyCode || '—', { x: x + 5, y: rowY, size: 7.5, font, color: black, maxWidth: cols[2].width - 10 }); x += cols[2].width;
        drawLines(page, nameLines, { x: x + 5, y: rowY, size: 7.5, font: bold, color: black }, lineHeight); x += cols[3].width;
        drawLines(page, fatherLines, { x: x + 5, y: rowY, size: 7.5, font, color: black }, lineHeight); x += cols[4].width;
        drawLines(page, contactLines, { x: x + 5, y: rowY, size: 7, font, color: black }, lineHeight); x += cols[5].width;
        page.drawText(fmtDate(s.dateOfBirth), { x: x + 5, y: rowY, size: 7.5, font, color: black, maxWidth: cols[6].width - 10 }); x += cols[6].width;
        page.drawText(fmtDate(s.admissionDate), { x: x + 5, y: rowY, size: 7.5, font, color: black, maxWidth: cols[7].width - 10 }); x += cols[7].width;
        drawLines(page, addressLines, { x: x + 5, y: rowY, size: 7, font, color: black }, lineHeight);

        y -= rowHeight;
      });

      // Per-group summary line
      ensureSpace(20);
      page.drawText(`${groupStudents.length} student${groupStudents.length === 1 ? '' : 's'} in ${groupKey}  |  ${m} M  |  ${f} F`,
        { x: margin, y: y - 2, size: 8, font: bold, color: navy });
      y -= 26;
    });

    if (students.length === 0) {
      page.drawText('No students match the selected filters.', { x: margin, y, size: 10, font, color: grayText });
    } else {
      ensureSpace(30);
      page.drawRectangle({ x: margin, y: y - 8, width: tableWidth, height: 26, color: navy });
      page.drawText(`GRAND TOTAL: ${grandTotal} students  |  ${grandM} M  |  ${grandF} F`,
        { x: margin + 10, y: y - 1, size: 10.5, font: bold, color: rgb(1, 1, 1) });
      y -= 34;
    }

    const pages = pdfDoc.getPages();
    pages.forEach((p, i) => {
      p.drawText(`Generated ${printDate.toISOString().slice(0, 10)} · GR Register · Page ${i + 1} of ${pages.length}`,
        { x: margin, y: 14, size: 7.5, font, color: grayText });
    });

    const bytes2 = await pdfDoc.save();
    return Buffer.from(bytes2);
  }

  // ============================================================
  // STUDENT 360 — Full Profile
  // ============================================================
  async getStudent360(id: string, schoolSlug: string, requestingUser?: ScopedUser) {
    assertValidObjectId(id, 'student');
    // B5: the teacher role never receives (and we never even read) fee data and
    // gets a DB-side exclusion projection of the student document.
    const teacher = isTeacherCaller(requestingUser);
    const student = teacher
      ? await this.studentModel.findOne({ _id: id, schoolSlug }).select(TEACHER_STUDENT_SELECT)
      : await this.studentModel.findOne({ _id: id, schoolSlug });
    if (!student) throw new NotFoundException('Student not found');

    const sid = new Types.ObjectId(id);
    const currentYear = student.currentAcademicYear;

    const [
      attendanceSummary, recentAttendance,
      feeSummary, recentFees,
      behaviourSummary, recentBehaviour,
      recentResults,
    ] = await Promise.all([
      // Attendance summary, lifetime-to-date for this student. NOT
      // filtered by academicYear: StudentAttendance.academicYear is
      // populated unreliably by the write paths (bulkMarkAttendance only
      // sets it from an optional top-level DTO field that the Teaching/
      // Student attendance screens never actually send, so real records
      // routinely have no academicYear on them at all) - matching on it
      // here silently found zero records for every student, always
      // showing 0%/0 days absent on this page's header even when the
      // Attendance tab's own calendar had real data for the same
      // student. Matches "recent attendance" just below, which already
      // never filtered on academicYear either.
      this.attendanceModel.aggregate([
        { $match: { studentId: sid } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      // Last 30 attendance records
      this.attendanceModel.find({ studentId: sid })
        .sort({ date: -1 }).limit(30).lean(),
      // Fee summary
      teacher ? Promise.resolve([] as any[]) : this.feeModel.aggregate([
        { $match: { studentId: sid, academicYear: currentYear } },
        { $group: {
          _id: '$status',
          count: { $sum: 1 },
          total: { $sum: '$netAmount' },
        }},
      ]),
      // Last 6 fee records
      teacher ? Promise.resolve([] as any[]) : this.feeModel.find({ studentId: sid })
        .sort({ month: -1 }).limit(6).lean(),
      // Behaviour summary
      this.behaviourModel.aggregate([
        { $match: { studentId: sid, academicYear: currentYear } },
        { $group: {
          _id: '$type',
          count: { $sum: 1 },
          totalPoints: { $sum: '$points' },
        }},
      ]),
      // Last 10 behaviour records
      this.behaviourModel.find({ studentId: sid })
        .sort({ date: -1 }).limit(10).lean(),
      // Last 5 assessment results
      this.resultModel.find({ studentId: sid })
        .sort({ date: -1 }).limit(5).lean(),
    ]);

    // Compute attendance percentage using the same shared rate math as
    // Attendance Compliance and the Student Attendance Reporting
    // dashboard (eldermin-backend#192), so "attendance %" means the same
    // thing everywhere in the app rather than a third, separate formula.
    const attMap = attendanceSummary.reduce((a: any, s: any) => {
      a[s._id] = s.count; return a;
    }, {} as any);
    const totalDays = Object.values(attMap).reduce((a: any, b: any) => a + b, 0) as number;
    const presentDays = (attMap['present'] || 0) + (attMap['late'] || 0);
    const expandedStatuses: string[] = [];
    for (const [status, count] of Object.entries(attMap)) {
      for (let i = 0; i < (count as number); i++) expandedStatuses.push(status);
    }
    const attendancePercentage = computeAttendanceRate(
      expandedStatuses, studentDayWeight, STUDENT_NON_SCHOOL_DAY_STATUSES,
    ) ?? 0;

    // Compute fee totals
    const feeMap = feeSummary.reduce((a: any, s: any) => {
      a[s._id] = { count: s.count, total: s.total }; return a;
    }, {} as any);

    // B1: union of the legacy student_behaviour (above) and behaviour_records (the Behaviour module / parent app store).
    // Same response fields as before; each recent item also carries `source` ('legacy' | 'records'). No migration, no deletes.
    const viewerRole = String(requestingUser?.role || requestingUser?.primaryRole || '');
    const [recordsSummary, recordsRecent]: [any[], any[]] = this.behaviourRecordModel
      ? await Promise.all([
        this.behaviourRecordModel.aggregate([
          { $match: { studentId: sid, schoolSlug, academicYear: currentYear } },
          { $group: { _id: '$type', count: { $sum: 1 }, totalPoints: { $sum: '$points' } } },
        ]),
        this.behaviourRecordModel.find({ studentId: sid, schoolSlug }).sort({ date: -1 }).limit(10).lean(),
      ]) as any
      : [[], []];
    // Mongoose keeps ONE model per name per connection and pdf.module.ts registers the name 'Behaviour' with BehaviourRecordSchema, so
    // depending on module load order `behaviourModel` can already BE behaviour_records. Never count / list the same collection twice.
    const sameStore = !!this.behaviourRecordModel && (this.behaviourModel as any)?.collection?.name !== undefined
      && (this.behaviourModel as any).collection.name === (this.behaviourRecordModel as any)?.collection?.name;
    const merged = mergeBehaviour360({
      legacySummary: sameStore ? [] : behaviourSummary, recordsSummary, legacyRecent: sameStore ? [] : recentBehaviour, recordsRecent,
      guardianView: viewerRole === 'parent' || viewerRole === 'student',
    });
    const behaviourMap = merged.summary;

    return {
      student,
      attendance: {
        summary: attMap,
        totalDays,
        presentDays,
        percentage: attendancePercentage,
        recent: recentAttendance,
      },
      fees: {
        summary: feeMap,
        recent: recentFees,
      },
      behaviour: {
        summary: behaviourMap,
        totalPoints: merged.totalPoints,
        recent: merged.recent,
      },
      assessments: {
        recent: recentResults,
      },
    };
  }

  // ── LMS Phase 3: Student 360 "Learning" tab ──────────────────
  // Deliberately its own endpoint rather than folded into getStudent360's
  // payload above - that aggregate is read on every single Student 360
  // page load regardless of which tab is open, so adding three more
  // queries (and a Syllabus/LessonProgress/QuizAttempt dependency) to it
  // would cost every admin opening a student's profile, not just the ones
  // who click into Learning. Needs tenantId (Syllabus's own scoping key,
  // not schoolSlug) - resolved from req.user the same way Parent Portal's
  // getMyCourses already does.
  async getStudentLearning(id: string, schoolSlug: string, tenantId: string) {
    const student = await this.studentModel.findOne({ _id: id, schoolSlug })
      .select('firstName lastName currentGrade currentSection campusId').lean();
    if (!student) throw new NotFoundException('Student not found');
    if (!tenantId) return { courses: [], quizzes: { attempted: 0, graded: 0, avgPercentage: null, recent: [] } };

    // LMS Phase 1: same shared visibility rule as Parent Portal's
    // getMyCourses - 'auto_by_class' syllabi by grade/section/campus,
    // 'manual' (elective) syllabi only via an active CourseEnrollment row,
    // so this admin summary doesn't show (or miscount lessons from) an
    // elective this student was never actually enrolled in.
    const [enrolledSyllabusIds, quizAttempts] = await Promise.all([
      this.enrollmentModel
        ? this.enrollmentModel.find({ tenantId, studentId: new Types.ObjectId(id), status: 'active' }).distinct('syllabusId')
        : Promise.resolve([]),
      this.quizAttemptModel.find({ studentId: new Types.ObjectId(id), schoolSlug }).sort({ submittedAt: -1 }).limit(20).lean(),
    ]);
    const visibilityFilter = buildCourseVisibilityFilter(tenantId, student as any, enrolledSyllabusIds);
    const syllabi = await this.syllabusModel.find(visibilityFilter).sort({ subjectName: 1 }).lean();

    let courses: any[] = [];
    if (syllabi.length > 0) {
      const progressRows = await this.lessonProgressModel.find({
        studentId: new Types.ObjectId(id), syllabusId: { $in: syllabi.map((s: any) => s._id) },
      }).lean();
      const progressByKey = new Map(progressRows.map((p: any) => [`${p.syllabusId}-${p.unitNo}-${p.topicNo}-${p.lessonNo}`, p]));

      courses = syllabi.map((s: any) => {
        let totalLessons = 0;
        let completedLessons = 0;
        let availableLessons = 0;
        for (const u of s.units || []) {
          for (const t of u.topics || []) {
            const sortedLessons = (t.lessons || []).slice().sort((a: any, b: any) => a.order - b.order);
            const isCompleted = (lessonNo: number) => progressByKey.get(`${s._id}-${u.unitNo}-${t.topicNo}-${lessonNo}`)?.status === 'completed';
            sortedLessons.forEach((l: any, idx: number) => {
              totalLessons += 1;
              if (isCompleted(l.lessonNo)) completedLessons += 1;
              if (!computeLessonLock(l, sortedLessons.slice(0, idx), t.sequentialLessons, isCompleted).locked) availableLessons += 1;
            });
          }
        }
        return {
          syllabusId: s._id, subjectName: s.subjectName, teacherName: s.teacherName,
          totalLessons, completedLessons, availableLessons,
          completionPct: totalLessons > 0 ? Math.round((completedLessons / totalLessons) * 100) : 0,
        };
      }).filter((c: any) => c.totalLessons > 0);
    }

    const graded = quizAttempts.filter((a: any) => a.status === 'graded' && a.obtainedMarks != null);
    const avgPercentage = graded.length > 0
      ? Math.round(graded.reduce((sum: number, a: any) => sum + ((a.obtainedMarks / a.totalMarks) * 100), 0) / graded.length)
      : null;

    return {
      courses,
      quizzes: {
        attempted: quizAttempts.length,
        graded: graded.length,
        avgPercentage,
        recent: quizAttempts.slice(0, 10).map((a: any) => ({
          assessmentTitle: a.assessmentTitle, subject: a.subject, status: a.status,
          obtainedMarks: a.obtainedMarks, totalMarks: a.totalMarks, submittedAt: a.submittedAt,
        })),
      },
    };
  }

  // ============================================================
  // DASHBOARD STATS
  // ============================================================
  async getDashboardStats(schoolSlug: string, academicYear?: string) {
    const filter: any = { schoolSlug };
    if (academicYear) filter.currentAcademicYear = academicYear;

    const [
      totalStudents, activeStudents, maleCount, femaleCount,
      gradeDistribution, newThisMonth, scholarship, specialNeeds,
      gradeSectionDistribution, sectionAgeStats, townDistribution,
    ] = await Promise.all([
      this.studentModel.countDocuments({ schoolSlug }),
      this.studentModel.countDocuments({ ...filter, status: 'active' }),
      this.studentModel.countDocuments({ ...filter, gender: 'male', status: 'active' }),
      this.studentModel.countDocuments({ ...filter, gender: 'female', status: 'active' }),
      this.studentModel.aggregate([
        { $match: { ...filter, status: 'active' } },
        { $group: { _id: '$currentGrade', count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
      this.studentModel.countDocuments({
        schoolSlug,
        createdAt: { $gte: new Date(new Date().setDate(1)) },
      }),
      this.studentModel.countDocuments({ ...filter, scholarshipHolder: true }),
      this.studentModel.countDocuments({ ...filter, specialNeeds: true }),
      // Grade+Section breakdown — same as gradeDistribution but split further.
      // male/female counts added for the dashboard's "Students by class"
      // gender-split bars (Academics breakdown widget) - additive fields,
      // every existing caller that only reads grade/section/count is
      // unaffected.
      this.studentModel.aggregate([
        { $match: { ...filter, status: 'active' } },
        { $group: {
          _id: { grade: '$currentGrade', section: '$currentSection' },
          count: { $sum: 1 },
          male: { $sum: { $cond: [{ $eq: ['$gender', 'male'] }, 1, 0] } },
          female: { $sum: { $cond: [{ $eq: ['$gender', 'female'] }, 1, 0] } },
        } },
        { $sort: { '_id.grade': 1, '_id.section': 1 } },
      ]),
      // Min/max/avg age per grade+section, computed from dateOfBirth as of today.
      // Using basic $subtract/$divide arithmetic (works on any MongoDB version)
      // rather than $dateDiff, which needs MongoDB 5.0+ — safer given this can't
      // be tested against the live Atlas cluster directly from here.
      this.studentModel.aggregate([
        { $match: { ...filter, status: 'active', dateOfBirth: { $exists: true, $ne: null } } },
        {
          $addFields: {
            ageYears: {
              $divide: [
                { $subtract: ['$$NOW', '$dateOfBirth'] },
                1000 * 60 * 60 * 24 * 365.25,
              ],
            },
          },
        },
        {
          $group: {
            _id: { grade: '$currentGrade', section: '$currentSection' },
            minAge: { $min: '$ageYears' },
            maxAge: { $max: '$ageYears' },
            avgAge: { $avg: '$ageYears' },
            count: { $sum: 1 },
          },
        },
        { $sort: { '_id.grade': 1, '_id.section': 1 } },
      ]),
      // Town-wise distribution (neighborhood/area, not the broader city)
      this.studentModel.aggregate([
        { $match: { ...filter, status: 'active', town: { $exists: true, $ne: '' } } },
        { $group: { _id: '$town', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
    ]);

    // Family-size distribution (from the Family module — linked via phone/CNIC
    // matching or manual assignment). Only counts VERIFIED families, since
    // retrofit-lastname groups start unverified and may be false positives.
    const families = await this.familyModel.find({ schoolSlug, verified: true }).lean();
    const familySizeBuckets: Record<string, number> = {};
    families.forEach(f => {
      const size = (f.studentIds || []).length;
      const key = size >= 3 ? '3+' : String(size);
      familySizeBuckets[key] = (familySizeBuckets[key] || 0) + 1;
    });
    const linkedStudentIds = new Set(families.flatMap(f => (f.studentIds || []).map((id: any) => String(id))));
    const unlinkedActiveCount = await this.studentModel.countDocuments({
      ...filter, status: 'active',
      _id: { $nin: Array.from(linkedStudentIds).map(id => new Types.ObjectId(id)) },
    });

    // Today's attendance summary
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const todayAttendance = await this.attendanceModel.aggregate([
      { $match: { schoolSlug, date: { $gte: today, $lt: tomorrow } } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);

    const attMap = todayAttendance.reduce((a: any, s: any) => {
      a[s._id] = s.count; return a;
    }, {} as any);

    // Fee collection this month
    const monthStart = new Date(new Date().setDate(1));
    const feesThisMonth = await this.feeModel.aggregate([
      { $match: { schoolSlug, paidDate: { $gte: monthStart } } },
      { $group: { _id: '$status', total: { $sum: '$paidAmount' } } },
    ]);

    // Outstanding fees
    const outstanding = await this.feeModel.aggregate([
      { $match: { schoolSlug, status: { $in: ['pending', 'overdue'] } } },
      { $group: { _id: null, total: { $sum: '$netAmount' } } },
    ]);

    return {
      students: {
        total: totalStudents, active: activeStudents,
        male: maleCount, female: femaleCount,
        newThisMonth, scholarship, specialNeeds,
      },
      gradeDistribution,
      gradeSectionDistribution: gradeSectionDistribution.map((r: any) => ({
        grade: r._id.grade, section: r._id.section, count: r.count, male: r.male, female: r.female,
      })),
      sectionAgeStats: sectionAgeStats.map((r: any) => ({
        grade: r._id.grade, section: r._id.section,
        minAge: Math.floor(r.minAge),
        maxAge: Math.floor(r.maxAge),
        avgAge: Math.round(r.avgAge * 10) / 10,
        count: r.count,
      })),
      townDistribution: townDistribution.map((r: any) => ({ town: r._id, count: r.count })),
      familyDistribution: {
        byChildrenCount: familySizeBuckets, // e.g. { "1": 40, "2": 15, "3+": 4 }
        totalFamilies: families.length,
        studentsNotYetLinked: unlinkedActiveCount,
      },
      todayAttendance: {
        present: attMap['present'] || 0,
        absent: attMap['absent'] || 0,
        late: attMap['late'] || 0,
        total: Object.values(attMap).reduce((a: any, b: any) => a + b, 0) as number,
      },
      fees: {
        collectedThisMonth: feesThisMonth.reduce((a: any, s: any) => a + (s.total || 0), 0),
        outstanding: outstanding[0]?.total || 0,
      },
    };
  }

  // Class-wise attendance for a single day, for the Institution Overview
  // dashboard's attendance widget - getDashboardStats' todayAttendance is
  // school-wide only (no class breakdown, no Leave/Holiday/Unmarked
  // buckets), and nothing else in the codebase aggregates attendance by
  // class for one specific day. Every StudentAttendance.status value maps
  // into exactly one of present/absent/leave/late, so totals always add up
  // without an "other" bucket.
  async getClassAttendanceDaySummary(schoolSlug: string, dateStr?: string) {
    const date = dateStr ? new Date(dateStr) : new Date();
    const dayStart = new Date(date);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(dayStart);
    dayEnd.setDate(dayEnd.getDate() + 1);

    const [classCounts, attendanceCounts, holiday] = await Promise.all([
      this.studentModel.aggregate([
        { $match: { schoolSlug, status: 'active' } },
        { $group: { _id: { grade: '$currentGrade', section: '$currentSection' }, total: { $sum: 1 } } },
      ]),
      this.attendanceModel.aggregate([
        { $match: { schoolSlug, date: { $gte: dayStart, $lt: dayEnd } } },
        { $group: { _id: { grade: '$grade', section: '$section', status: '$status' }, count: { $sum: 1 } } },
      ]),
      // Same school-wide ('gradeLevels: []') holiday check assertValidSchoolDay
      // uses above - this widget doesn't need the per-grade-scoped variant.
      this.calendarEventModel.findOne({
        schoolSlug, type: { $in: ['holiday', 'public_holiday'] }, gradeLevels: { $size: 0 },
        startDate: { $lte: dayEnd }, endDate: { $gte: dayStart },
      }).select('title').lean(),
    ]);

    const PRESENT_STATUSES = new Set(['present', 'half_day', 'half_day_am', 'half_day_pm']);
    const LEAVE_STATUSES = new Set(['on_leave', 'excused', 'medical']);

    type ClassRow = { grade: string; section: string; total: number; present: number; absent: number; leave: number; late: number };
    const classMap = new Map<string, ClassRow>();
    for (const c of classCounts as any[]) {
      const grade = c._id.grade, section = c._id.section || '';
      classMap.set(`${grade}|${section}`, { grade, section, total: c.total, present: 0, absent: 0, leave: 0, late: 0 });
    }
    for (const a of attendanceCounts as any[]) {
      const row = classMap.get(`${a._id.grade}|${a._id.section || ''}`);
      if (!row) continue; // attendance marked for a class with no currently-active students - ignore
      if (PRESENT_STATUSES.has(a._id.status)) row.present += a.count;
      else if (a._id.status === 'absent') row.absent += a.count;
      else if (LEAVE_STATUSES.has(a._id.status)) row.leave += a.count;
      else if (a._id.status === 'late') row.late += a.count;
    }

    const classes = Array.from(classMap.values())
      .map((c) => ({ ...c, unmarked: Math.max(0, c.total - c.present - c.absent - c.leave - c.late) }))
      .sort((a, b) => a.grade.localeCompare(b.grade) || a.section.localeCompare(b.section));

    const totals = classes.reduce((acc, c) => {
      acc.total += c.total; acc.present += c.present; acc.absent += c.absent;
      acc.leave += c.leave; acc.late += c.late; acc.unmarked += c.unmarked;
      return acc;
    }, { total: 0, present: 0, absent: 0, leave: 0, late: 0, unmarked: 0 });

    return {
      date: dayStart.toISOString().slice(0, 10),
      isHoliday: !!holiday,
      holidayTitle: holiday?.title,
      totals: {
        ...totals,
        classesCount: classes.length,
        markedPct: totals.total ? Math.round(((totals.total - totals.unmarked) / totals.total) * 100) : 0,
      },
      classes,
    };
  }

  // Student-side twin of HR's Staff getUpcomingReminders - same
  // nextOccurrence/daysUntil math, over Student.dateOfBirth instead of
  // Staff.dateOfBirth, for the dashboard's Birthdays widget. No existing
  // query anywhere computes student birthday proximity.
  async getUpcomingStudentBirthdays(schoolSlug: string, withinDays = 30) {
    const students = await this.studentModel
      .find({ schoolSlug, status: 'active', dateOfBirth: { $exists: true, $ne: null } },
        { firstName: 1, lastName: 1, dateOfBirth: 1, currentGrade: 1, currentSection: 1 })
      .lean();

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const nextOccurrence = (date: Date) => {
      const d = new Date(date);
      const next = new Date(today.getFullYear(), d.getMonth(), d.getDate());
      if (next < today) next.setFullYear(today.getFullYear() + 1);
      return next;
    };
    const daysUntil = (d: Date) => Math.round((d.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

    const birthdays = students
      .map((s: any) => {
        const next = nextOccurrence(s.dateOfBirth);
        const inDays = daysUntil(next);
        return {
          studentId: s._id,
          name: `${s.firstName} ${s.lastName}`,
          grade: s.currentGrade,
          section: s.currentSection,
          dateOfBirth: s.dateOfBirth,
          date: next,
          inDays,
          type: 'birthday' as const,
        };
      })
      .filter((b) => b.inDays <= withinDays)
      .sort((a, b) => a.inDays - b.inDays);

    return { birthdays };
  }

  // ============================================================
  // ATTENDANCE
  // ============================================================
  // A duplicate-key hit here means the same student/date/subject
  // combination was written concurrently (e.g. a double-submitted save,
  // or two tabs/devices saving the same class at once) - the second
  // write's upsert filter race loses to the first. Detects both the
  // single-document error shape (err.code) and the shape a bulkWrite's
  // MongoBulkWriteError actually carries (code on nested writeErrors,
  // not the top-level error, in recent MongoDB driver versions) so
  // neither call site lets it fall through as a raw, un-actionable 500.
  private isDuplicateKeyError(err: any): boolean {
    if (!err) return false;
    if (err.code === 11000) return true;
    const writeErrors = err.writeErrors || err.result?.result?.writeErrors || err.result?.writeErrors;
    if (Array.isArray(writeErrors) && writeErrors.some((e: any) => e?.code === 11000 || e?.err?.code === 11000)) return true;
    return typeof err.message === 'string' && err.message.includes('E11000');
  }

  /** A short, loggable summary of a bulkWrite failure - name, message, and
   * the writeErrors array (whichever of the shapes it actually came in
   * under) - so a duplicate-key error this code couldn't pin down to a
   * specific record is at least fully visible in the logs next time,
   * instead of being a complete guess. */
  private describeBulkWriteError(err: any): string {
    try {
      const writeErrors = err?.writeErrors || err?.result?.result?.writeErrors || err?.result?.writeErrors;
      return JSON.stringify({ name: err?.name, code: err?.code, message: err?.message, writeErrors });
    } catch {
      return String(err?.message || err);
    }
  }

  async markAttendance(dto: MarkAttendanceDto) {
    const dayStatus = await this.checkSchoolDay(dto.schoolSlug as string, dto.date, dto.grade);
    if (!dayStatus.valid) throw new BadRequestException(`Cannot mark attendance: ${dayStatus.reason}`);

    const date = new Date(dto.date);
    date.setHours(0, 0, 0, 0);

    // subject is part of the match key, not just the update, so a
    // subject-wise school gets one real record per student per day per
    // subject instead of each subject's save overwriting the last one -
    // dto.subject is undefined for a 'daily'-mode school, which matches
    // the null default every existing pre-this-feature record already
    // has (Mongo treats "field absent" and "field is null" the same way
    // for an equality match), so daily mode's one-record-per-day
    // behavior is unchanged.
    //
    // The match filter is deliberately {studentId, date, subject} ONLY -
    // exactly the unique index's own fields, NOT also schoolSlug. A
    // teacher reported this save deterministically 409ing on the SAME
    // single request every time (confirmed via the browser network tab -
    // one request, not a race between two) - caused by schoolSlug being
    // in the match filter despite not being part of the unique index: if
    // an existing record's stored schoolSlug ever drifted from what the
    // current request carries (a stale/cached auth claim, a campus-slug
    // change, etc.), the filter found no match, the upsert tried to
    // INSERT a new document, and that insert collided with the unique
    // index's (studentId, date, subject) key that the existing record
    // already held - a genuine, deterministic structural mismatch, not a
    // timing race, and retrying the identical op would just fail the
    // identical way forever. schoolSlug is still written on every save
    // (via $set below), so this also self-heals any already-drifted
    // record back to the caller's current, correct schoolSlug.
    //
    // studentId is matched as EITHER a string or an ObjectId for the same
    // reason: this collection has years of records written with
    // studentId stored as a plain string (bulkWrite/raw driver writes
    // bypass Mongoose's schema casting), alongside newer ones stored as a
    // real ObjectId. Confirmed directly from production data - e.g. a
    // student with an existing string-typed studentId record for a given
    // date, whose filter here used ONLY the ObjectId form, found no
    // match, attempted an insert, and that insert's own $set (which
    // included dto.studentId's string form) ended up with the exact same
    // (studentId, date, subject) key the string-typed record already
    // held - a duplicate-key error on every single attempt, forever,
    // since nothing about the mismatch ever changes on retry. Matching
    // both forms here, while always WRITING the canonical ObjectId form
    // below, self-heals every record to the correct type going forward.
    const studentIdMatch = Types.ObjectId.isValid(dto.studentId)
      ? { $in: [dto.studentId, new Types.ObjectId(dto.studentId)] }
      : dto.studentId;
    let saved;
    try {
      saved = await this.attendanceModel.findOneAndUpdate(
        { studentId: studentIdMatch, date, subject: dto.subject || null },
        { $set: { ...dto, date, studentId: new Types.ObjectId(dto.studentId), schoolSlug: dto.schoolSlug, subject: dto.subject || null } },
        { upsert: true, new: true },
      );
    } catch (err: any) {
      if (this.isDuplicateKeyError(err)) {
        throw new ConflictException(`Attendance for ${dto.studentName || 'this student'} on ${date.toDateString()} was just saved by another request - please refresh and try again.`);
      }
      throw err;
    }
    await this.notifyAttendance(dto.schoolSlug as string, [{ studentId: dto.studentId, status: (dto as any).status, date }]);
    return saved;
  }

  /** In-app heads-up to the guardian when their child is marked absent or late, plus SMS if the school opted in. */
  private async notifyAttendance(schoolSlug: string, rows: Array<{ studentId: string; status?: string; date: Date }>) {
    for (const r of rows) {
      if (r.status !== 'absent' && r.status !== 'late') continue;
      await notifyGuardiansOfStudents(this.attendanceModel.db, [r.studentId], {
        schoolSlug, type: 'other', title: r.status === 'absent' ? 'Marked absent today' : 'Marked late today',
        body: `Your child was marked ${r.status} on ${r.date.toDateString()}.`, relatedEntityId: String(r.studentId),
      });
    }
    // Not awaited: sending a class's worth of SMS must never slow down or
    // fail the attendance save itself.
    void this.sendAttendanceSms(schoolSlug, rows).catch((err) => this.logger.warn(`Attendance SMS failed: ${err?.message}`));
  }

  private async sendAttendanceSms(schoolSlug: string, rows: Array<{ studentId: string; status?: string; date: Date }>) {
    if (!this.smsService) return;
    const flagged = rows.filter((r) => r.status === 'absent' || r.status === 'late');
    if (!flagged.length) return;
    const ids = flagged.map((r) => String(r.studentId)).filter((id) => Types.ObjectId.isValid(id));
    const [students, school] = await Promise.all([
      this.studentModel.find({ _id: { $in: ids }, schoolSlug }).select('firstName lastName guardians').lean(),
      this.schoolModel.findOne({ slug: schoolSlug }).select('name').lean(),
    ]);
    const byId = new Map(students.map((s: any) => [String(s._id), s]));
    const items = flagged.flatMap((r) => {
      const s: any = byId.get(String(r.studentId));
      if (!s) return [];
      const guardians: any[] = Array.isArray(s.guardians) ? s.guardians : [];
      const g = guardians.find((x) => x.isPrimary && x.phone) || guardians.find((x) => x.phone);
      return [{ studentId: String(r.studentId), studentName: [s.firstName, s.lastName].filter(Boolean).join(' '), phone: g?.phone, status: r.status!, date: r.date }];
    });
    await this.smsService.sendAttendanceAlerts(schoolSlug, (school as any)?.name, items);
  }

  async bulkMarkAttendance(dto: BulkAttendanceDto) {
    // Check each distinct (date, grade) pair in the batch once rather than
    // once per student - a whole-class save is almost always one date/one
    // grade, but a mixed-grade bulk save (e.g. a coordinator submitting
    // several sections at once) is still validated per grade correctly.
    const uniquePairs = new Map<string, { date: string; grade?: string }>();
    for (const r of dto.records) uniquePairs.set(`${r.date}|${r.grade || ''}`, { date: r.date, grade: r.grade });
    for (const { date, grade } of uniquePairs.values()) {
      const dayStatus = await this.checkSchoolDay(dto.schoolSlug as string, date, grade);
      if (!dayStatus.valid) throw new BadRequestException(`Cannot mark attendance: ${dayStatus.reason}`);
    }

    const buildOp = (r: any) => {
      const date = new Date(r.date);
      date.setHours(0, 0, 0, 0);
      // Matches ONLY the unique index's own fields (studentId, date,
      // subject) - NOT also schoolSlug - see the comment on this same fix
      // in markAttendance above for why including schoolSlug in the match
      // filter caused a deterministic (not race-based) 409 on every
      // single save for a record whose stored schoolSlug had drifted from
      // the current request's. schoolSlug is still written on every save,
      // healing any drift.
      //
      // studentId is matched as EITHER a string or an ObjectId - same fix
      // as markAttendance, for the same confirmed-in-production reason:
      // years of this collection's records have studentId stored as a
      // plain string (raw bulkWrite ops bypass Mongoose's schema
      // casting), so an ObjectId-only filter found zero matches for those
      // records, attempted an insert, and that insert's own $set (which
      // used to spread the string-typed r.studentId straight through)
      // collided with the exact (studentId, date, subject) key the
      // string-typed record already held - deterministically, every
      // time, for the exact same students. Always WRITING the canonical
      // ObjectId form below self-heals every record to the correct type.
      const studentIdMatch = Types.ObjectId.isValid(r.studentId)
        ? { $in: [r.studentId, new Types.ObjectId(r.studentId)] }
        : r.studentId;
      return {
        filter: { studentId: studentIdMatch, date, subject: r.subject || null },
        update: { $set: { ...r, date, studentId: new Types.ObjectId(r.studentId), schoolSlug: dto.schoolSlug, academicYear: dto.academicYear, subject: r.subject || null } },
        upsert: true,
      };
    };
    const ops = dto.records.map(r => ({ updateOne: buildOp(r) }));

    let result;
    try {
      // ordered: false so one student's duplicate-key race doesn't abort
      // the rest of the class's attendance from saving - a bulkWrite
      // defaults to ordered:true, which is exactly why a single collision
      // mid-batch used to also wipe out every other student's save in
      // the same request (matching the "most of the class still
      // unmarked" symptom this bug produced).
      result = await this.attendanceModel.bulkWrite(ops as any, { ordered: false });
    } catch (err: any) {
      if (!this.isDuplicateKeyError(err)) throw err;

      // A duplicate-key hit here almost always means another concurrent
      // request's upsert already INSERTED the very same brand-new
      // (studentId, date, subject) document a moment earlier - this can
      // only happen the first time a class's attendance is ever saved
      // for that date, since an update to an already-existing record
      // never races this way. It isn't a real conflict in what's being
      // saved (this request's own data is exactly what the teacher just
      // submitted) - it only ever used to LOOK like one, because the old
      // code threw a blanket error for the whole class the instant ANY
      // one student in the batch hit this, even though ordered:false had
      // already saved every other student fine. Retrying just the
      // handful that actually collided - now as a plain update against
      // the document the other request just created - finishes the
      // batch instead of making the teacher re-save students who were
      // never actually in conflict.
      const writeErrors = err.writeErrors || err.result?.result?.writeErrors || err.result?.writeErrors || [];
      const failedIndexes = [...new Set((writeErrors as any[]).map((e: any) => e?.index).filter((i: any) => typeof i === 'number'))];

      // Prefer retrying just the specific record(s) the driver pinned
      // down - but if that shape isn't recognized (a different Mongo
      // driver/Mongoose version can wrap a bulk-write error differently
      // than expected here), fall back to retrying the WHOLE original
      // batch rather than giving up immediately: every op in it is a
      // plain upsert of the teacher's own just-submitted data, so
      // re-running it is always safe and idempotent - an op that already
      // succeeded just updates itself again to the same value, and an op
      // that lost the insert race now finds the document the other
      // request just created and updates it instead of trying to insert
      // again. This is what actually closes the race in every case,
      // independent of whether the per-record indexes could be parsed.
      const retryOps = failedIndexes.length > 0
        ? failedIndexes.map(i => ({ updateOne: buildOp(dto.records[i]) }))
        : ops;
      if (failedIndexes.length === 0) {
        this.logger.warn(`bulkMarkAttendance: duplicate-key error with no parseable per-record index - retrying the full ${dto.records.length}-record batch. Raw error: ${this.describeBulkWriteError(err)}`);
      }

      try {
        await this.attendanceModel.bulkWrite(retryOps as any, { ordered: false });
      } catch (retryErr: any) {
        if (!this.isDuplicateKeyError(retryErr)) throw retryErr;
        this.logger.warn(`bulkMarkAttendance: retry still conflicted for ${failedIndexes.length || dto.records.length} of ${dto.records.length} record(s). Raw retry error: ${this.describeBulkWriteError(retryErr)}`);
        throw new ConflictException(
          failedIndexes.length > 0
            ? `${failedIndexes.length} of ${dto.records.length} attendance record(s) in this batch were just saved by another request and could not be reconciled automatically - please refresh and try again.`
            : 'Some attendance records in this batch were just saved by another request - please refresh and try again.',
        );
      }
      result = { acknowledged: true, reconciledConflicts: failedIndexes.length || dto.records.length };
    }
    await this.notifyAttendance(dto.schoolSlug as string, dto.records.map((r: any) => ({ studentId: r.studentId, status: r.status, date: new Date(r.date) })));
    return result;
  }

  /** Revert a wrongly-marked attendance record back to "Not marked" so it
   * can be re-marked correctly. Hard-deletes the one record (the global
   * AuditLogInterceptor already captures who/when/what for this DELETE,
   * so the undo itself stays auditable without a bespoke trail here). */
  async revertAttendance(id: string, schoolSlug: string, requestingUser: any) {
    assertValidObjectId(id, 'attendance record');
    const record = await this.attendanceModel.findOne({ _id: id, schoolSlug });
    if (!record) throw new NotFoundException('Attendance record not found');
    // Same class-section scoping a class teacher is already held to when
    // marking - they can only revert attendance for their own class(es),
    // never reach into another teacher's.
    resolveClassSectionScope(requestingUser, record.grade, record.section);
    await record.deleteOne();
    return { success: true, studentId: record.studentId, date: record.date };
  }

  async getAttendance(schoolSlug: string, query: AttendanceQueryDto) {
    const { page, limit, studentId, grade, section, date, from, to, status, month, subject } = query;
    const { skip } = paged(page, limit);

    const filter: any = { schoolSlug };
    if (studentId) filter.studentId = new Types.ObjectId(studentId);
    // gradeMatcher/sectionMatcher, not exact equality - the grade/section
    // on an attendance record is a free-text snapshot taken from the
    // marking teacher's own class assignment at save time (e.g. "Grade 3"
    // or "GRADE-3" or "3" depending on how/when that assignment was set
    // up), while an admin filtering this report picks the canonical name
    // from the Grade master. An exact-string filter silently returned zero
    // rows for real, correctly-saved records whenever those two spellings
    // didn't match byte-for-byte - the same bug class already fixed for
    // getStudents (Assessments' Enter Marks / Student Directory).
    if (grade) filter.grade = gradeMatcher(grade);
    if (section) filter.section = sectionMatcher(section);
    if (status) filter.status = status;
    // Unfiltered in subject-wise mode returns every subject's record for
    // the day (one per subject) - the caller decides whether to group by
    // subject or narrow with this.
    if (subject) filter.subject = subject;
    // `date` (exact single day) takes priority — it's what the daily
    // marking register actually sends. dayBounds() normalizes the same
    // way markAttendance/bulkMarkAttendance do (local-midnight start,
    // exclusive next-day end), so a day picked in the register always
    // matches exactly what was written for that day, regardless of
    // server timezone.
    if (date) {
      const { start, end } = dayBounds(date);
      filter.date = { $gte: start, $lt: end };
    } else if (month) {
      const [y, m] = month.split('-').map(Number);
      filter.date = {
        $gte: new Date(y, m - 1, 1),
        $lt: new Date(y, m, 1),
      };
    } else if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = dayBounds(from).start;
      if (to) filter.date.$lt = dayBounds(to).end;
    }

    const [data, total] = await Promise.all([
      this.attendanceModel.find(filter).sort({ date: -1 }).skip(skip).limit(limit!),
      this.attendanceModel.countDocuments(filter),
    ]);

    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit!) } };
  }

  async getStudentAttendanceSummary(studentId: string, schoolSlug: string, month?: string) {
    assertValidObjectId(studentId, 'student');
    // both id forms: records written through the bulk route carry a string studentId (aggregate() bypasses the id-match plugin)
    const filter: any = { studentId: idForms(studentId), schoolSlug };
    if (month) {
      const [y, m] = month.split('-').map(Number);
      filter.date = { $gte: new Date(y, m - 1, 1), $lt: new Date(y, m, 1) };
    }
    return this.attendanceModel.aggregate([
      { $match: filter },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
  }

  /** Comprehensive, multi-category attendance INSIGHTS for one student -
   * the Student 360 Attendance tab's own endpoint, loaded only when that
   * tab is opened (same "don't cost every tab" convention as the Learning
   * tab's getStudentLearning, not folded into getStudent360's payload).
   * Categories: an overview (rate + status breakdown + below-threshold
   * flag), a monthly trend (last 12 months with data), a day-of-week
   * absence pattern, current/longest attendance streaks, and how this
   * student's rate compares to their own class's average over the same
   * marked period. Lifetime-to-date, not filtered by academicYear - same
   * reason as getStudent360 (see the comment there). */
  async getStudentAttendanceInsights(studentId: string, schoolSlug: string) {
    assertValidObjectId(studentId, 'student');
    const sid = new Types.ObjectId(studentId);

    const records = await this.attendanceModel.find({ studentId: sid, schoolSlug })
      .sort({ date: 1 }).lean();

    const countable = (records as any[]).filter((r) => !STUDENT_NON_SCHOOL_DAY_STATUSES.has(r.status));
    const statuses = countable.map((r) => r.status);

    const counts: Record<string, number> = {};
    for (const s of statuses) counts[s] = (counts[s] || 0) + 1;
    const presentCount = counts.present || 0;
    const lateCount = counts.late || 0;
    const absentCount = counts.absent || 0;
    const halfDayCount = (counts.half_day_am || 0) + (counts.half_day_pm || 0) + (counts.half_day || 0);
    const onLeaveCount = (counts.on_leave || 0) + (counts.medical || 0) + (counts.excused || 0);
    const ratePercent = computeAttendanceRate(statuses, studentDayWeight, STUDENT_NON_SCHOOL_DAY_STATUSES);
    const thresholdPercent = DEFAULT_MIN_STUDENT_ATTENDANCE_PERCENT;

    const overview = {
      ratePercent, totalDays: countable.length,
      presentCount, lateCount, absentCount, halfDayCount, onLeaveCount,
      belowThreshold: isBelowThreshold(ratePercent, thresholdPercent), thresholdPercent,
    };

    // Monthly trend - every calendar month that has marked data, capped
    // to the most recent 12 so a long-enrolled student's chart stays
    // readable rather than growing unbounded.
    const byMonth = new Map<string, string[]>();
    for (const r of countable) {
      const key = new Date(r.date).toISOString().slice(0, 7); // YYYY-MM
      if (!byMonth.has(key)) byMonth.set(key, []);
      byMonth.get(key)!.push(r.status);
    }
    const monthlyTrend = Array.from(byMonth.entries())
      .map(([month, monthStatuses]) => ({
        month,
        ratePercent: computeAttendanceRate(monthStatuses, studentDayWeight, STUDENT_NON_SCHOOL_DAY_STATUSES),
        presentCount: monthStatuses.filter((s) => s === 'present' || s === 'late').length,
        absentCount: monthStatuses.filter((s) => s === 'absent').length,
        totalDays: monthStatuses.length,
      }))
      .sort((a, b) => a.month.localeCompare(b.month))
      .slice(-12);

    const weekdayPattern = computeWeekdayAbsencePattern(countable);
    const streaks = computeAttendanceStreaks(countable);

    // Class comparison - this student's rate vs. their current class's
    // average rate over the same marked records. gradeMatcher/
    // sectionMatcher, not exact equality - same fix as the Attendance
    // Report (eldermin-backend#229) so a class/section spelling drift
    // never silently shows "no data" here either.
    let classComparison: { classRatePercent: number | null; studentRatePercent: number | null; classSize: number } | null = null;
    const latest = records[records.length - 1] as any;
    if (latest?.grade) {
      const classFilter: any = { schoolSlug, grade: gradeMatcher(latest.grade) };
      if (latest.section) classFilter.section = sectionMatcher(latest.section);
      const classRecords = await this.attendanceModel.find(classFilter).lean();
      const classByStudent = new Map<string, string[]>();
      for (const r of classRecords as any[]) {
        const key = String(r.studentId);
        const arr = classByStudent.get(key) || [];
        arr.push(r.status);
        classByStudent.set(key, arr);
      }
      const classRates = Array.from(classByStudent.values())
        .map((s) => computeAttendanceRate(s, studentDayWeight, STUDENT_NON_SCHOOL_DAY_STATUSES))
        .filter((r): r is number => r !== null);
      const classRatePercent = classRates.length
        ? Math.round((classRates.reduce((a, b) => a + b, 0) / classRates.length) * 10) / 10
        : null;
      classComparison = { classRatePercent, studentRatePercent: ratePercent, classSize: classByStudent.size };
    }

    return {
      overview, monthlyTrend, weekdayPattern, streaks, classComparison,
      firstRecordDate: records[0]?.date ?? null,
      lastRecordDate: records[records.length - 1]?.date ?? null,
    };
  }

  /** Comprehensive student attendance REPORT: one row per student over a
   * date range (attendance %, present/late/absent/half-day/on-leave
   * breakdown), a daily attendance-rate trend across the filtered group,
   * and an at-risk list (below a configurable threshold, or showing a
   * same-weekday absence pattern worth a school's attention) - the
   * read-only reporting counterpart to the daily mark/bulk-mark
   * endpoints above. Reuses the exact rate/threshold math already
   * shipped for Attendance Compliance (attendance-compliance.util) so
   * "attendance %" means the same thing everywhere in the app.
   * Unpaginated by design, same convention as getStudentTenureReport -
   * a report needs every matching record, not one page. */
  async getStudentAttendanceSummaryReport(
    schoolSlug: string,
    filters: { from?: string; to?: string; campusId?: string; grade?: string; section?: string; studentId?: string; threshold?: number } = {},
  ) {
    const filter: any = { schoolSlug };
    if (filters.studentId) filter.studentId = new Types.ObjectId(filters.studentId);
    // See the matching comment in getAttendance above - same free-text
    // grade/section drift, same gradeMatcher/sectionMatcher fix. This is
    // the admin-facing Attendance Report, so the bug this fixes is exactly
    // "teacher marked attendance for months, admin's report shows nothing".
    if (filters.grade) filter.grade = gradeMatcher(filters.grade);
    if (filters.section) filter.section = sectionMatcher(filters.section);
    if (filters.from || filters.to) {
      filter.date = {};
      if (filters.from) filter.date.$gte = dayBounds(filters.from).start;
      if (filters.to) filter.date.$lt = dayBounds(filters.to).end;
    }

    // Campus isn't stored on StudentAttendance itself (only on the
    // Student doc) - resolve matching student ids first, same approach
    // AttendanceComplianceService uses.
    if (filters.campusId && !filters.studentId) {
      const ids = await this.studentModel.find({ schoolSlug, campusId: filters.campusId }).distinct('_id');
      filter.studentId = { $in: ids };
    }

    const threshold = filters.threshold ?? DEFAULT_MIN_STUDENT_ATTENDANCE_PERCENT;
    const rawRecords = await this.attendanceModel.find(filter).sort({ date: 1 }).lean();

    // One record per student per calendar day, keeping the most recently
    // updated one. Without this, a subject-wise school's several
    // per-subject records for the same day (or any leftover duplicate
    // document from before the unique index below included `subject`)
    // each counted as a separate "day" of present/absent - this is why a
    // single-day report filter could show a student "Present: 2" and
    // report different absentees than the teacher's own daily register
    // for that same date.
    const latestPerDay = new Map<string, any>();
    for (const r of rawRecords as any[]) {
      const key = `${r.studentId}|${new Date(r.date).toISOString().slice(0, 10)}`;
      const existing = latestPerDay.get(key);
      if (!existing || new Date(r.updatedAt || r.createdAt || r.date) > new Date(existing.updatedAt || existing.createdAt || existing.date)) {
        latestPerDay.set(key, r);
      }
    }
    const records = Array.from(latestPerDay.values()).sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

    const byStudent = new Map<string, { studentName: string; grade: string; section: string; records: any[] }>();
    for (const r of records as any[]) {
      const sid = String(r.studentId);
      if (!byStudent.has(sid)) byStudent.set(sid, { studentName: r.studentName, grade: r.grade, section: r.section, records: [] });
      byStudent.get(sid)!.records.push(r);
    }

    const rows = Array.from(byStudent.entries()).map(([studentId, g]) => {
      const statuses = g.records.map((r) => r.status);
      const counts: Record<string, number> = {};
      for (const s of statuses) counts[s] = (counts[s] || 0) + 1;
      const presentCount = counts.present || 0;
      const lateCount = counts.late || 0;
      const absentCount = counts.absent || 0;
      const halfDayCount = (counts.half_day_am || 0) + (counts.half_day_pm || 0) + (counts.half_day || 0);
      const onLeaveCount = (counts.on_leave || 0) + (counts.medical || 0) + (counts.excused || 0);
      const attendanceRate = computeAttendanceRate(statuses, studentDayWeight, STUDENT_NON_SCHOOL_DAY_STATUSES);

      // Same-weekday absence pattern - shared with Student 360's
      // attendance insights (computeWeekdayAbsencePattern).
      const { patternFlag } = computeWeekdayAbsencePattern(g.records);

      return {
        studentId, studentName: g.studentName, grade: g.grade, section: g.section || '—',
        markedDays: g.records.length,
        presentCount, lateCount, absentCount, halfDayCount, onLeaveCount,
        attendanceRate, belowThreshold: isBelowThreshold(attendanceRate, threshold), patternFlag,
      };
    }).sort((a, b) => a.studentName.localeCompare(b.studentName));

    // Daily trend across every student in the filtered group - what a
    // "today's dip in attendance" chart needs.
    const byDate = new Map<string, string[]>();
    for (const r of records as any[]) {
      const key = new Date(r.date).toISOString().slice(0, 10);
      if (!byDate.has(key)) byDate.set(key, []);
      byDate.get(key)!.push(r.status);
    }
    const trend = Array.from(byDate.entries())
      .map(([date, statuses]) => ({
        date,
        attendanceRate: computeAttendanceRate(statuses, studentDayWeight, STUDENT_NON_SCHOOL_DAY_STATUSES) ?? 0,
        presentCount: statuses.filter((s) => s === 'present' || s === 'late').length,
        absentCount: statuses.filter((s) => s === 'absent').length,
        total: statuses.length,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const atRisk = rows
      .filter((r) => r.belowThreshold || r.patternFlag)
      .sort((a, b) => (a.attendanceRate ?? 100) - (b.attendanceRate ?? 100));

    const overallRate = rows.length > 0
      ? Math.round((rows.reduce((sum, r) => sum + (r.attendanceRate ?? 0), 0) / rows.length) * 10) / 10
      : null;

    return { rows, trend, atRisk, threshold, overallRate, from: filters.from, to: filters.to, total: rows.length };
  }

  // ============================================================
  // FEE MANAGEMENT
  // ============================================================
  async createFee(dto: CreateFeeDto) {
    const netAmount = (dto.amount - (dto.discount || 0));
    const fee = new this.feeModel({ ...dto, netAmount });
    return fee.save();
  }

  async getFees(schoolSlug: string, query: FeeQueryDto) {
    const { page, limit, studentId, grade, month, status, feeType, academicYear } = query;
    const { skip } = paged(page, limit);

    const filter: any = { schoolSlug };
    if (studentId) filter.studentId = new Types.ObjectId(studentId);
    if (grade) filter.grade = grade;
    if (month) filter.month = month;
    if (status) filter.status = status;
    if (feeType) filter.feeType = feeType;
    if (academicYear) filter.academicYear = academicYear;

    const [data, total] = await Promise.all([
      this.feeModel.find(filter).sort({ month: -1 }).skip(skip).limit(limit!),
      this.feeModel.countDocuments(filter),
    ]);

    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit!) } };
  }

  async collectFee(id: string, schoolSlug: string, dto: CollectFeeDto) {
    const fee = await this.feeModel.findOne({ _id: id, schoolSlug });
    if (!fee) throw new NotFoundException('Fee record not found');

    const totalPaid = (fee.paidAmount || 0) + dto.paidAmount;
    const newStatus = totalPaid >= (fee.netAmount || fee.amount)
      ? 'paid' : 'partial';

    return this.feeModel.findByIdAndUpdate(
      id,
      {
        $set: {
          paidAmount: totalPaid,
          status: newStatus,
          paidDate: new Date(),
          paymentMethod: dto.paymentMethod,
          receiptNumber: dto.receiptNumber,
          collectedBy: dto.collectedBy,
          remarks: dto.remarks,
        },
      },
      { new: true },
    );
  }

  async getFeeStatement(studentId: string, schoolSlug: string) {
    const fees = await this.feeModel.find({ studentId: new Types.ObjectId(studentId), schoolSlug })
      .sort({ month: -1 });

    const summary = await this.feeModel.aggregate([
      { $match: { studentId: new Types.ObjectId(studentId), schoolSlug } },
      { $group: {
        _id: '$status',
        count: { $sum: 1 },
        totalAmount: { $sum: '$netAmount' },
        totalPaid: { $sum: '$paidAmount' },
      }},
    ]);

    return { fees, summary };
  }

  // ============================================================
  // BEHAVIOUR
  // ============================================================
  /**
   * Legacy student_behaviour store (web Student Profile "Log Behaviour", POST /students/behaviour). The student is looked up by id IN THE CALLER'S SCHOOL
   * and the stored name always comes from that record (the client's name is never trusted, and the web does not send one); a missing category becomes
   * 'general'. Unknown / other-school student -> 404, nothing written.
   */
  async createBehaviour(dto: CreateBehaviourDto) {
    if (!dto.schoolSlug) throw new BadRequestException('A school context is required.');
    const student: any = await this.studentModel.findOne({ _id: dto.studentId, schoolSlug: dto.schoolSlug }).select('firstName lastName').lean();
    if (!student) throw new NotFoundException('Student not found');
    const studentName = `${student.firstName || ''} ${student.lastName || ''}`.trim() || 'Student';
    const behaviour = new this.behaviourModel({ ...dto, studentName, category: dto.category || 'general' });
    return behaviour.save();
  }

  async getBehaviour(schoolSlug: string, query: BehaviourQueryDto) {
    const { page, limit, studentId, type, grade, severity, from, to, resolved } = query;
    const { skip } = paged(page, limit);

    const filter: any = { schoolSlug };
    if (studentId) filter.studentId = new Types.ObjectId(studentId);
    if (type) filter.type = type;
    if (grade) filter.grade = grade;
    if (severity) filter.severity = severity;
    if (resolved !== undefined) filter.resolved = resolved;
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = new Date(from);
      if (to) filter.date.$lte = new Date(to);
    }

    const [data, total] = await Promise.all([
      this.behaviourModel.find(filter).sort({ date: -1 }).skip(skip).limit(limit!),
      this.behaviourModel.countDocuments(filter),
    ]);

    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit!) } };
  }

  async updateBehaviour(id: string, schoolSlug: string, dto: UpdateBehaviourDto) {
    const record = await this.behaviourModel.findOneAndUpdate(
      { _id: id, schoolSlug }, { $set: dto }, { new: true },
    );
    if (!record) throw new NotFoundException('Behaviour record not found');
    return record;
  }

  // ============================================================
  // ASSESSMENT RESULTS
  // ============================================================
  async createResult(dto: CreateAssessmentResultDto) {
    const totalMax = dto.subjectResults.reduce((a, s) => a + s.maxMarks, 0);
    const totalObtained = dto.subjectResults.reduce((a, s) => a + s.obtainedMarks, 0);
    const percentage = totalMax > 0
      ? parseFloat(((totalObtained / totalMax) * 100).toFixed(1)) : 0;

    const result = new this.resultModel({
      ...dto,
      totalMaxMarks: totalMax,
      totalObtainedMarks: totalObtained,
      percentage,
      overallGrade: percentToGrade(percentage),
      date: new Date(dto.date),
    });
    return result.save();
  }

  async getResults(schoolSlug: string, studentId?: string, grade?: string, type?: string) {
    const filter: any = { schoolSlug };
    if (studentId) filter.studentId = new Types.ObjectId(studentId);
    if (grade) filter.grade = grade;
    if (type) filter.assessmentType = type;

    return this.resultModel.find(filter).sort({ date: -1 }).limit(50);
  }

  // ============================================================
  // REPORTS
  // ============================================================
  async getClassReport(schoolSlug: string, grade: string, section: string, academicYear: string) {
    const students = await this.studentModel.find({
      schoolSlug, currentGrade: grade,
      ...(section ? { currentSection: section } : {}),
      status: 'active',
    }).lean();

    const studentIds = students.map(s => s._id);

    const [attendanceStats, feeStats, behaviourStats] = await Promise.all([
      this.attendanceModel.aggregate([
        { $match: { studentId: { $in: studentIds }, schoolSlug, academicYear } },
        { $group: { _id: { studentId: '$studentId', status: '$status' }, count: { $sum: 1 } } },
      ]),
      this.feeModel.aggregate([
        { $match: { studentId: { $in: studentIds }, schoolSlug, academicYear } },
        { $group: { _id: { studentId: '$studentId', status: '$status' }, total: { $sum: '$netAmount' } } },
      ]),
      this.behaviourModel.aggregate([
        { $match: { studentId: { $in: studentIds }, schoolSlug, academicYear } },
        { $group: { _id: { studentId: '$studentId', type: '$type' }, count: { $sum: 1 } } },
      ]),
    ]);

    return { students, grade, section, academicYear, attendanceStats, feeStats, behaviourStats };
  }

  // ============================================================
  // BULK IMPORT
  // ============================================================

  private csvEscape(field: string): string {
    if (field.includes(',') || field.includes('"') || field.includes('\n')) {
      return `"${field.replace(/"/g, '""')}"`;
    }
    return field;
  }

  generateImportTemplate(): string {
    const headers = [
      'firstName', 'lastName', 'dateOfBirth', 'gender', 'currentGrade',
      'currentSection', 'currentRollNumber', 'admissionNumber',
      'personalEmail', 'personalPhone', 'address', 'town', 'city', 'province',
      'guardianName', 'guardianRelation', 'guardianPhone', 'guardianEmail',
    ];
    // Guidance row: starts with '#' so it's visually unmistakable as an
    // instruction (not a student) and is automatically skipped by the
    // importer even if someone forgets to delete it before uploading.
    // Fields containing commas MUST go through csvEscape — this row is
    // exactly the kind of thing that silently breaks a naive CSV join.
    const guidance = [
      '# REQUIRED', '# REQUIRED (leave blank if student has one name only)',
      '# REQUIRED — DD/MM/YYYY or YYYY-MM-DD', '# REQUIRED — male or female',
      '# REQUIRED — e.g. Grade 5, Prek-2, KG',
      'e.g. A', 'e.g. 12', 'leave blank to auto-generate',
      'optional', 'optional — digits only',
      'if address has a comma, wrap the whole field in quotes',
      'optional — neighborhood/area, e.g. North Nazimabad, Gulberg, F.B. Area',
      'optional', 'optional',
      'optional', 'e.g. Father, Mother, Guardian',
      'optional', 'optional',
    ].map(f => this.csvEscape(f));
    const example = [
      'SAMPLE', 'DELETE-THIS-ROW', '2015-03-12', 'male', 'Grade 5',
      'A', '12', 'ADM-2026-0001',
      '', '03001234567', '123 Main Blvd', 'North Nazimabad', 'Karachi', 'Sindh',
      'Muhammad Khan', 'father', '03009876543', 'father@example.com',
    ];
    return [headers.join(','), guidance.join(','), example.join(',')].join('\n');
  }

  // RFC4180-aware CSV parser: naive split(newline) then split(',') breaks the
  // moment any field is quoted and contains a comma or an embedded line break
  // (both are valid CSV and both are common in real address fields) — a quoted
  // field like "Flat no,302\nVilla Nazimabad" was being sliced into two broken
  // rows before, silently shifting every column after it on the wrapped row.
  private parseCsv(buffer: Buffer): { headers: string[]; rows: string[][] } {
    let text = buffer.toString('utf-8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // strip UTF-8 BOM if present

    const records: string[][] = [];
    let field = '';
    let record: string[] = [];
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; } // escaped quote
          else inQuotes = false;
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        record.push(field.trim());
        field = '';
      } else if (ch === '\r') {
        // skip — \n (or end) handles the line break
      } else if (ch === '\n') {
        record.push(field.trim());
        field = '';
        if (record.some(c => c.length > 0)) records.push(record);
        record = [];
      } else {
        field += ch;
      }
    }
    // last field/record if file doesn't end with a newline
    if (field.length > 0 || record.length > 0) {
      record.push(field.trim());
      if (record.some(c => c.length > 0)) records.push(record);
    }

    if (records.length < 2) throw new BadRequestException('CSV file has no data rows');
    const [headers, ...rows] = records;
    return { headers: headers.map(h => h.trim()), rows };
  }

  // Excel exports a date-formatted cell as its underlying serial number
  // (days since 1899-12-30) when the CSV export doesn't preserve display
  // formatting — e.g. '44716' instead of '2022-05-05'. A bare 5-digit
  // number in this field is essentially always this, not a real date typed
  // by a human, so convert it rather than let `new Date(44716)` silently
  // produce a nonsense 1970s date.
  private parseFlexibleDate(raw: string): Date | null {
    const trimmed = (raw || '').replace(/[?|]/g, '').trim();
    if (!trimmed) return null;

    // Excel date-serial number leaking through from a CSV export that
    // dropped the cell's display format (e.g. '44716' instead of a date).
    if (/^\d{4,6}$/.test(trimmed)) {
      const serial = parseInt(trimmed, 10);
      if (serial > 20000 && serial < 60000) {
        const excelEpoch = Date.UTC(1899, 11, 30);
        return new Date(excelEpoch + serial * 86400000);
      }
    }

    // Day-first DD/MM/YYYY or DD-MM-YYYY — the standard convention here,
    // but JS's native Date() assumes US MM/DD/YYYY and silently mis-parses
    // or rejects it (e.g. '18/07/2022' has no month 18, so it fails).
    const dayFirst = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
    if (dayFirst) {
      let [, d, m, y] = dayFirst;
      if (y.length === 2) y = (parseInt(y, 10) > 30 ? '19' : '20') + y;
      const day = parseInt(d, 10), month = parseInt(m, 10), year = parseInt(y, 10);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        const date = new Date(Date.UTC(year, month - 1, day));
        if (!isNaN(date.getTime())) return date;
      }
      return null; // e.g. a typo'd day/month like '06/-9/2021' — genuinely bad data
    }

    const parsed = new Date(trimmed);
    return isNaN(parsed.getTime()) ? null : parsed;
  }

  async previewBulkImport(schoolSlug: string, file: Express.Multer.File) {
    if (!file) throw new BadRequestException('No file uploaded');
    const { headers, rows } = this.parseCsv(file.buffer);

    const col = (name: string) => headers.findIndex(h => h.toLowerCase() === name.toLowerCase());
    const idx: Record<string, number> = {
      firstName: col('firstName'), lastName: col('lastName'),
      dateOfBirth: col('dateOfBirth'), gender: col('gender'),
      currentGrade: col('currentGrade'), currentSection: col('currentSection'),
      currentRollNumber: col('currentRollNumber'), admissionNumber: col('admissionNumber'),
      personalEmail: col('personalEmail'), personalPhone: col('personalPhone'),
      address: col('address'), town: col('town'), city: col('city'), province: col('province'),
      guardianName: col('guardianName'), guardianRelation: col('guardianRelation'),
      guardianPhone: col('guardianPhone'), guardianEmail: col('guardianEmail'),
    };

    const required = ['firstName', 'lastName', 'dateOfBirth', 'gender', 'currentGrade'];
    for (const r of required) {
      if (idx[r] === -1) {
        throw new BadRequestException(`CSV is missing required column: ${r}`);
      }
    }

    const existing = await this.studentModel.find({ schoolSlug })
      .select('admissionNumber firstName lastName dateOfBirth').lean();
    const byAdmission = new Map(existing.filter((s: any) => s.admissionNumber).map((s: any) => [s.admissionNumber, s]));
    const byNameDob = new Map(existing.map((s: any) =>
      [`${(s.firstName || '').toLowerCase()}|${(s.lastName || '').toLowerCase()}|${s.dateOfBirth ? new Date(s.dateOfBirth).toISOString().slice(0,10) : ''}`, s]));

    // Resolve each row's currentGrade/currentSection against the real
    // Institution Setup Grade/Section master - a CSV cell is free text, so
    // without this, every typo/casing variant ("Grade-1" vs "GRADE-1") and
    // grade+section mix-up ("KG-B" typed into the grade column) gets
    // persisted verbatim and leaks into the Student Directory's filters
    // (see getDistinctGradesSections). Not a hard-blocking error, since a
    // school may not have its Grade master set up yet - just silently
    // normalized to the canonical name when a confident match exists, and
    // flagged as a warning (not an error) otherwise so the row still imports.
    const normalize = (s: string) => String(s || '').trim().toLowerCase().replace(/[\s_-]+/g, '');
    const masterGrades = await this.gradeModel.find({ schoolSlug, isActive: true }).lean();
    const gradeByNorm = new Map<string, string>();
    const sectionIndex = new Map<string, { gradeName: string; sectionName: string }>();
    for (const g of masterGrades) {
      gradeByNorm.set(normalize(g.name), g.name);
      for (const s of g.sections || []) {
        if ((s as any).isActive === false || !s.name) continue;
        sectionIndex.set(normalize(s.name), { gradeName: g.name, sectionName: s.name });
      }
    }
    const resolveGradeSection = (rawGrade: string, rawSection: string) => {
      let grade = gradeByNorm.get(normalize(rawGrade));
      let section: string | undefined;
      if (grade) {
        const g = masterGrades.find((m) => m.name === grade);
        section = (g?.sections || []).find((s: any) => normalize(s.name) === normalize(rawSection))?.name;
      } else {
        const bySection = sectionIndex.get(normalize(rawGrade));
        if (bySection) { grade = bySection.gradeName; section = bySection.sectionName; }
      }
      if (!section) {
        const direct = sectionIndex.get(normalize(rawSection));
        if (direct && (!grade || direct.gradeName === grade)) { grade = grade || direct.gradeName; section = direct.sectionName; }
      }
      return { grade, section, matched: !!grade };
    };

    const preview: any[] = [];
    const duplicates: any[] = [];
    let validCount = 0;

    rows.forEach((cols, i) => {
      const rowNum = i + 2;

      // Skip the template's own guidance row (starts with '#') and the
      // obviously-a-placeholder sample row, in case someone forgets to
      // delete either before uploading their real data.
      const firstCell = (cols[0] || '').trim();
      if (firstCell.startsWith('#') || firstCell.toUpperCase() === 'SAMPLE') {
        return;
      }

      const errors: string[] = [];
      const get = (key: string) => {
        const v = idx[key] !== -1 ? cols[idx[key]] : '';
        return (v ?? '').replace(/^\?+/, '').trim();
      };

      const firstName = get('firstName');
      const lastName = get('lastName');
      const dobRaw = get('dateOfBirth');
      const gender = get('gender').toLowerCase();
      const currentGrade = get('currentGrade');
      const admissionNumber = get('admissionNumber');

      if (!firstName) errors.push("missing required field 'firstName'");
      if (!lastName) errors.push("missing required field 'lastName'");
      if (!currentGrade) errors.push("missing required field 'currentGrade'");

      let dateOfBirth: Date | null = null;
      if (!dobRaw) {
        errors.push("missing required field 'dateOfBirth'");
      } else {
        dateOfBirth = this.parseFlexibleDate(dobRaw);
        if (!dateOfBirth) {
          errors.push(`invalid dateOfBirth '${dobRaw}' — use YYYY-MM-DD`);
        }
      }

      if (!gender) {
        errors.push("missing required field 'gender'");
      } else if (!['male', 'female'].includes(gender)) {
        errors.push(`invalid gender '${gender}' — must be 'male' or 'female'`);
      }

      const email = get('personalEmail');
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        errors.push(`invalid email format '${email}'`);
      }

      let duplicateOf: any = null;
      if (admissionNumber && byAdmission.has(admissionNumber)) {
        duplicateOf = byAdmission.get(admissionNumber);
      } else {
        const key = `${firstName.toLowerCase()}|${lastName.toLowerCase()}|${dateOfBirth && !isNaN(dateOfBirth.getTime()) ? dateOfBirth.toISOString().slice(0,10) : ''}`;
        if (byNameDob.has(key)) duplicateOf = byNameDob.get(key);
      }

      const rawSection = get('currentSection');
      const resolved = masterGrades.length > 0 ? resolveGradeSection(currentGrade, rawSection) : { grade: undefined, section: undefined, matched: true };
      const warnings: string[] = [];
      if (masterGrades.length > 0 && !resolved.matched) {
        warnings.push(`currentGrade '${currentGrade}' does not match any class in Institution Setup → Classes & Sections — imported as-is`);
      }

      const rowData = {
        firstName, lastName,
        dateOfBirth: dateOfBirth && !isNaN(dateOfBirth.getTime()) ? dateOfBirth.toISOString().slice(0,10) : dobRaw,
        gender, currentGrade: resolved.grade || currentGrade,
        currentSection: resolved.section || rawSection,
        currentRollNumber: get('currentRollNumber'),
        admissionNumber,
        personalEmail: email,
        personalPhone: get('personalPhone'),
        address: get('address'),
        town: get('town'),
        city: get('city'),
        province: get('province'),
        guardianName: get('guardianName'),
        guardianRelation: get('guardianRelation'),
        guardianPhone: get('guardianPhone'),
        guardianEmail: get('guardianEmail'),
      };

      if (errors.length > 0) {
        preview.push({ row: rowNum, data: rowData, errors });
        return;
      }
      validCount++;

      if (duplicateOf) {
        duplicates.push({
          row: rowNum,
          matchedOn: admissionNumber && byAdmission.has(admissionNumber) ? 'admissionNumber' : 'name+dateOfBirth',
          existingStudentId: duplicateOf._id,
        });
      }

      preview.push({ row: rowNum, data: rowData, errors: [], warnings, isDuplicate: !!duplicateOf });
    });

    return {
      totalRows: rows.length,
      validRows: validCount,
      invalidRows: rows.length - validCount,
      preview,
      duplicates,
    };
  }

  async commitBulkImport(
    schoolSlug: string,
    academicYear: string,
    rows: any[],
    duplicateAction: 'skip' | 'update' | 'createAnyway' = 'skip',
    campusId?: string,
  ) {
    if (!rows || rows.length === 0) throw new BadRequestException('No rows to import');

    let created = 0, updated = 0, skipped = 0;
    const failed: any[] = [];

    const importable = rows.filter(r => !(r.errors && r.errors.length > 0));
    skipped += rows.length - importable.length;

    // Batch-fetch every possible existing match ONCE instead of one findOne
    // per row (was ~2 sequential DB round-trips per row — for a few hundred
    // students that's easily enough to blow past a request timeout).
    const admissionNumbers = importable.map(r => r.data.admissionNumber).filter(Boolean);
    const existingByAdmission = admissionNumbers.length
      ? await this.studentModel.find({ schoolSlug, admissionNumber: { $in: admissionNumbers } }).lean()
      : [];
    const admissionMap = new Map(existingByAdmission.map((s: any) => [s.admissionNumber, s]));

    const existingAll = await this.studentModel.find({ schoolSlug })
      .select('admissionNumber firstName lastName dateOfBirth currentGrade currentSection currentAcademicYear currentRollNumber status').lean();
    const nameDobMap = new Map(existingAll.map((s: any) =>
      [`${(s.firstName || '').toLowerCase()}|${(s.lastName || '').toLowerCase()}|${s.dateOfBirth ? new Date(s.dateOfBirth).toISOString().slice(0, 10) : ''}`, s]));

    // Same duplicate-roll-number guard as every other write path
    // (createStudent/updateStudent/createFromEnrollment) - seeded from
    // every already-active student, then updated as each row is processed
    // so two rows in the SAME csv claiming the same roll number in the
    // same class are caught too, not just collisions against pre-existing
    // students.
    const rollKey = (grade: any, section: any, year: any, roll: any) =>
      `${normalizeGradeName(grade)}|${normalizeSectionName(section)}|${year || ''}|${String(roll ?? '').trim()}`;
    const takenRollNumbers = new Map<string, string>();
    for (const s of existingAll as any[]) {
      if (s.status !== 'active' || !s.currentRollNumber) continue;
      takenRollNumbers.set(
        rollKey(s.currentGrade, s.currentSection, s.currentAcademicYear, s.currentRollNumber),
        `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'another student',
      );
    }

    const toInsert: any[] = [];
    const updateOps: any[] = [];
    const usedStudentIds = new Set<string>();
    const year = new Date().getFullYear();
    // studentId has a GLOBAL unique index (not scoped per school), so seed
    // the used-set with every existing id for this year across all schools
    // too — not just checking uniqueness within this one batch.
    const existingIdsThisYear = await this.studentModel
      .find({ studentId: { $regex: `^STU-${year}-` } })
      .select('studentId').lean();
    existingIdsThisYear.forEach((s: any) => usedStudentIds.add(s.studentId));

    const generateUniqueStudentId = (): string => {
      let id: string;
      do {
        const random = Math.floor(1000 + Math.random() * 9000);
        id = `STU-${year}-${random}`;
      } while (usedStudentIds.has(id));
      usedStudentIds.add(id);
      return id;
    };

    // Template says 'leave blank to auto-generate' for admissionNumber but
    // nothing actually generated one — blank values were just passed
    // through as-is. Same collision-avoidance pattern as studentId.
    const usedAdmissionNumbers = new Set<string>();
    const existingAdmissionsThisYear = await this.studentModel
      .find({ schoolSlug, admissionNumber: { $regex: `^ADM-${year}-` } })
      .select('admissionNumber').lean();
    existingAdmissionsThisYear.forEach((s: any) => usedAdmissionNumbers.add(s.admissionNumber));
    const generateUniqueAdmissionNumber = (): string => {
      let num: string;
      do {
        const random = Math.floor(1000 + Math.random() * 9000);
        num = `ADM-${year}-${random}`;
      } while (usedAdmissionNumbers.has(num));
      usedAdmissionNumbers.add(num);
      return num;
    };

    for (const row of importable) {
      const admissionNumber = row.data.admissionNumber;
      const nameDobKey = `${(row.data.firstName || '').toLowerCase()}|${(row.data.lastName || '').toLowerCase()}|${row.data.dateOfBirth || ''}`;
      const existing = (admissionNumber && admissionMap.get(admissionNumber)) || nameDobMap.get(nameDobKey);

      if (existing) {
        if (duplicateAction === 'skip') { skipped++; continue; }
        if (duplicateAction === 'update') {
          const newRoll = String(row.data.currentRollNumber ?? '').trim();
          if (newRoll) {
            const newKey = rollKey(row.data.currentGrade, row.data.currentSection, (existing as any).currentAcademicYear, newRoll);
            const oldKey = rollKey((existing as any).currentGrade, (existing as any).currentSection, (existing as any).currentAcademicYear, (existing as any).currentRollNumber);
            const holder = takenRollNumbers.get(newKey);
            if (holder && newKey !== oldKey) {
              failed.push({ row: row.row, error: `Roll number ${newRoll} is already used by ${holder} in this class - row skipped. Assign a different roll number and re-import this row.` });
              continue;
            }
            if (oldKey !== newKey) takenRollNumbers.delete(oldKey);
            takenRollNumbers.set(newKey, `${row.data.firstName || (existing as any).firstName || ''} ${row.data.lastName || (existing as any).lastName || ''}`.trim() || 'another student');
          }
          const setFields: any = {
            currentGrade: row.data.currentGrade,
            currentSection: row.data.currentSection,
            currentRollNumber: row.data.currentRollNumber,
            personalEmail: row.data.personalEmail,
            personalPhone: row.data.personalPhone,
            address: row.data.address,
            town: row.data.town,
            city: row.data.city,
            province: row.data.province,
          };
          // Backfill admission number for existing records that never got
          // one (e.g. created before auto-generation was added) — updating
          // a duplicate shouldn't leave it permanently blank.
          if (!(existing as any).admissionNumber) {
            setFields.admissionNumber = row.data.admissionNumber || generateUniqueAdmissionNumber();
          }
          // Same backfill logic for campusId - re-running an import with
          // duplicateAction='update' is a natural opportunity to fix
          // records that were created before campus assignment existed.
          if (!(existing as any).campusId && campusId) {
            setFields.campusId = campusId;
          }
          updateOps.push({
            updateOne: {
              filter: { _id: existing._id },
              update: { $set: setFields },
            },
          });
          continue;
        }
        // duplicateAction === 'createAnyway' falls through to insert below
      }

      const newStudentRoll = String(row.data.currentRollNumber ?? '').trim();
      if (newStudentRoll) {
        const key = rollKey(row.data.currentGrade, row.data.currentSection, academicYear, newStudentRoll);
        const holder = takenRollNumbers.get(key);
        if (holder) {
          failed.push({ row: row.row, error: `Roll number ${newStudentRoll} is already used by ${holder} in this class - row skipped. Assign a different roll number and re-import this row.` });
          continue;
        }
        takenRollNumbers.set(key, `${row.data.firstName || ''} ${row.data.lastName || ''}`.trim() || 'another student');
      }

      const studentId = generateUniqueStudentId();
      const allowedRelations = ['father', 'mother', 'guardian'];
      const normalizedRelation = (row.data.guardianRelation || '').toLowerCase().trim();
      const guardians = row.data.guardianName ? [{
        name: row.data.guardianName,
        relation: allowedRelations.includes(normalizedRelation) ? normalizedRelation : 'guardian',
        phone: normalizePhone(row.data.guardianPhone) || undefined,
        email: row.data.guardianEmail,
        isPrimary: true,
      }] : [];

      toInsert.push({
        _row: row.row,
        doc: {
          studentId,
          firstName: row.data.firstName,
          lastName: row.data.lastName,
          dateOfBirth: new Date(row.data.dateOfBirth),
          gender: row.data.gender,
          currentGrade: row.data.currentGrade,
          currentSection: row.data.currentSection,
          currentRollNumber: row.data.currentRollNumber,
          currentAcademicYear: academicYear,
          admissionNumber: row.data.admissionNumber || generateUniqueAdmissionNumber(),
          personalEmail: row.data.personalEmail,
          personalPhone: row.data.personalPhone,
          address: row.data.address,
          town: row.data.town,
          city: row.data.city,
          province: row.data.province,
          guardians,
          schoolSlug,
          status: 'active',
          ...(campusId ? { campusId } : {}),
        },
      });
    }

    if (updateOps.length > 0) {
      const result = await this.studentModel.bulkWrite(updateOps, { ordered: false });
      updated += result.modifiedCount || 0;
    }

    if (toInsert.length > 0) {
      // NOTE: insertMany() was tried here first but mysteriously resolved
      // successfully with insertedCount=0 and zero documents actually
      // persisted (confirmed via an immediate same-request re-query) —
      // with no thrown error to explain why. Individual .create() calls
      // are the same operation type used successfully everywhere else in
      // this codebase (Leads, Tenants, Users, tickets), so falling back to
      // that here rather than continue chasing insertMany's specific
      // silent failure. Still avoids the original N sequential
      // duplicate-check queries per row, which was the actual timeout cause.
      for (const item of toInsert) {
        try {
          await this.studentModel.create(item.doc);
          created++;
        } catch (err: any) {
          failed.push({ row: item._row, error: err.message || 'Insert failed' });
        }
      }
    }

    return { created, updated, skipped, failed };
  }

  // ============================================================
  // MEDICAL RECORD — Health tab (Student 360)
  // ============================================================

  async getMedicalRecord(schoolSlug: string, studentId: string) {
    return this.medicalRecordModel.findOne({ schoolSlug, studentId }).lean();
  }

  async upsertMedicalRecord(schoolSlug: string, studentId: string, dto: any) {
    return this.medicalRecordModel.findOneAndUpdate(
      { schoolSlug, studentId },
      { $set: { ...dto, schoolSlug, studentId } },
      { new: true, upsert: true },
    );
  }

  // ============================================================
  // STUDENT NOTES — Notes tab (Student 360)
  // ============================================================

  async getStudentNotes(schoolSlug: string, studentId: string) {
    return this.studentNoteModel.find({ schoolSlug, studentId }).sort({ createdAt: -1 }).lean();
  }

  async createStudentNote(schoolSlug: string, studentId: string, dto: any, createdByName: string) {
    if (!dto?.content?.trim()) throw new BadRequestException('Note content is required.');
    return this.studentNoteModel.create({ ...dto, schoolSlug, studentId, createdByName });
  }

  // ============================================================
  // STUDENT DOCUMENTS — Documents tab (Student 360)
  // ============================================================

  async getStudentDocuments(schoolSlug: string, studentId: string) {
    return this.studentDocumentRecordModel.find({ schoolSlug, studentId }).sort({ createdAt: -1 }).lean();
  }

  async createStudentDocument(schoolSlug: string, studentId: string, dto: any, uploadedByName: string) {
    if (!dto?.label?.trim()) throw new BadRequestException('Label is required.');
    if (!dto?.s3Key?.trim()) throw new BadRequestException('File key is required.');
    return this.studentDocumentRecordModel.create({ ...dto, schoolSlug, studentId, uploadedByName });
  }

  // ============================================================
  // ACADEMIC HISTORY — History tab (Student 360)
  // ============================================================

  async getAcademicHistory(schoolSlug: string, studentId: string) {
    return this.academicHistoryRecordModel.find({ schoolSlug, studentId }).sort({ yearLabel: -1 }).lean();
  }

  async createAcademicHistory(schoolSlug: string, studentId: string, dto: any) {
    if (!dto?.yearLabel?.trim()) throw new BadRequestException('Academic year label is required.');
    return this.academicHistoryRecordModel.create({ ...dto, schoolSlug, studentId });
  }

  // ============================================================
  // ENROLLMENT FIELDS — custom fields for the enrollment wizard
  // (Step 7 "Services") and the admin's "Manage Enrollment Fields"
  // panel, scoped per school.
  // ============================================================

  async getEnrollmentFields(schoolSlug: string) {
    return this.enrollmentFieldModel
      .find({ schoolSlug })
      .sort({ section: 1, sortOrder: 1 })
      .lean();
  }

  async createEnrollmentField(schoolSlug: string, data: any) {
    if (!data?.label?.trim()) throw new BadRequestException('Label is required.');
    if (!data?.fieldKey?.trim()) throw new BadRequestException('fieldKey is required.');
    const { isSystemField: _ignored, schoolSlug: _ignored2, ...safeData } = data;
    return this.enrollmentFieldModel.create({ ...safeData, schoolSlug, isSystemField: false });
  }

  async updateEnrollmentField(schoolSlug: string, id: string, data: any) {
    const { isSystemField, schoolSlug: _ignored, ...safeData } = data || {};
    const updated = await this.enrollmentFieldModel.findOneAndUpdate(
      { _id: id, schoolSlug, isSystemField: false },
      { $set: safeData },
      { new: true },
    ).lean();
    if (!updated) throw new BadRequestException('Field not found or cannot update system fields.');
    return updated;
  }

  async deleteEnrollmentField(schoolSlug: string, id: string) {
    const deleted = await this.enrollmentFieldModel.findOneAndDelete({
      _id: id,
      schoolSlug,
      isSystemField: false,
    });
    if (!deleted) throw new BadRequestException('Field not found or cannot delete system fields.');
    return { message: 'Custom field deleted' };
  }

  async seedDefaultEnrollmentFields(schoolSlug: string) {
    const existing = await this.enrollmentFieldModel.countDocuments({ schoolSlug });
    if (existing > 0) return { message: 'Fields already seeded', count: existing };

    const defaultFields = [
      { label: 'Previous School Name', fieldKey: 'previousSchoolName', fieldType: 'text', section: 'admission', sortOrder: 1, isSystemField: true },
      { label: 'Previous Grade', fieldKey: 'previousGrade', fieldType: 'text', section: 'admission', sortOrder: 2, isSystemField: true },
      { label: 'Transfer Certificate No', fieldKey: 'transferCertNo', fieldType: 'text', section: 'admission', sortOrder: 3, isSystemField: true },
      { label: 'Admission Type', fieldKey: 'admissionType', fieldType: 'select', options: ['new', 'transfer', 'readmission', 'lateral'], section: 'admission', sortOrder: 4, isRequired: true, isSystemField: true },
      { label: 'Nationality', fieldKey: 'nationality', fieldType: 'text', section: 'personal', sortOrder: 1, isSystemField: true },
      { label: 'Second Nationality', fieldKey: 'secondNationality', fieldType: 'text', section: 'personal', sortOrder: 2, isSystemField: true },
      { label: 'Religion', fieldKey: 'religion', fieldType: 'select', options: ['Islam', 'Christianity', 'Hinduism', 'Judaism', 'Buddhism', 'Other'], section: 'personal', sortOrder: 3, isSystemField: true },
      { label: 'Mother Tongue', fieldKey: 'motherTongue', fieldType: 'text', section: 'personal', sortOrder: 4, isSystemField: true },
      { label: 'Place of Birth', fieldKey: 'placeOfBirth', fieldType: 'text', section: 'personal', sortOrder: 5, isSystemField: true },
      { label: 'Passport Number', fieldKey: 'passportNo', fieldType: 'text', section: 'personal', sortOrder: 6, isSystemField: true },
      { label: 'National ID', fieldKey: 'nationalId', fieldType: 'text', section: 'personal', sortOrder: 7, isSystemField: true },
      { label: 'Birth Certificate No', fieldKey: 'birthCertNo', fieldType: 'text', section: 'personal', sortOrder: 8, isSystemField: true },
      { label: 'Has Transport Service', fieldKey: 'hasTransport', fieldType: 'checkbox', section: 'services', sortOrder: 1, isSystemField: true },
      { label: 'Transport Route', fieldKey: 'transportRoute', fieldType: 'text', section: 'services', sortOrder: 2, isSystemField: true },
      { label: 'Transport Stop', fieldKey: 'transportStop', fieldType: 'text', section: 'services', sortOrder: 3, isSystemField: true },
      { label: 'Has Hostel Service', fieldKey: 'hasHostel', fieldType: 'checkbox', section: 'services', sortOrder: 4, isSystemField: true },
      { label: 'Has Cafeteria Service', fieldKey: 'hasCafeteria', fieldType: 'checkbox', section: 'services', sortOrder: 5, isSystemField: true },
      { label: 'Sibling at School', fieldKey: 'hasSibling', fieldType: 'checkbox', section: 'services', sortOrder: 6, isSystemField: true },
      { label: 'Sibling Admission No', fieldKey: 'siblingAdmissionNo', fieldType: 'text', section: 'services', sortOrder: 7, isSystemField: true },
      { label: 'Has Special Educational Needs', fieldKey: 'isSEN', fieldType: 'checkbox', section: 'health', sortOrder: 1, isSystemField: true },
      { label: 'SEN Details', fieldKey: 'senDetails', fieldType: 'textarea', section: 'health', sortOrder: 2, isSystemField: true },
      { label: 'Dietary Restrictions', fieldKey: 'dietaryRestrictions', fieldType: 'text', section: 'health', sortOrder: 3, isSystemField: true },
      { label: 'PE Restrictions', fieldKey: 'peRestrictions', fieldType: 'textarea', section: 'health', sortOrder: 4, isSystemField: true },
      { label: 'Emergency Medical Action', fieldKey: 'emergencyAction', fieldType: 'textarea', section: 'health', sortOrder: 5, isSystemField: true },
    ];

    await this.enrollmentFieldModel.insertMany(
      defaultFields.map(f => ({ ...f, schoolSlug })),
    );
    return { message: 'Default enrollment fields seeded', count: defaultFields.length };
  }

  // ============================================================
  // ADMIN LEAVE REQUESTS — parent-submitted StudentLeave, reviewed by a
  // school admin (any TEACHING_ADMIN_ROLES caller), regardless of whether
  // they are the student's class teacher. See staff-portal.service.ts for
  // the separate class-teacher-only review path used by the Teacher app.
  // ============================================================

  async listLeaveRequests(schoolSlug: string, query: { status?: string; limit?: string }) {
    if (!this.studentLeaveModel) return { items: [] };
    const limit = Math.min(Math.max(parseInt(query.limit || '50', 10) || 50, 1), 200);
    const filter: any = { schoolSlug };
    if (['pending', 'approved', 'rejected'].includes(query.status || '')) filter.status = query.status;
    const items = await this.studentLeaveModel.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    return { items };
  }

  async reviewLeaveRequest(
    schoolSlug: string,
    id: string,
    dto: { status: 'approved' | 'rejected'; remarks?: string },
    adminUser: any,
  ) {
    if (!this.studentLeaveModel) throw new NotFoundException('Leave request not found');
    if (!Types.ObjectId.isValid(id)) throw new NotFoundException('Leave request not found');
    const leave: any = await this.studentLeaveModel.findOne({ _id: id, schoolSlug });
    if (!leave) throw new NotFoundException('Leave request not found');
    if (leave.status !== 'pending') throw new ConflictException(`This request was already ${leave.status}.`);

    leave.status = dto.status;
    leave.approverName = adminUser?.name || 'School Admin';
    leave.approverNote = dto.remarks?.trim() || undefined;
    leave.approvedAt = new Date();
    await leave.save();

    if (this.notificationModel) {
      try {
        await this.notificationModel.create({
          recipientUserId: leave.requestedByUserId,
          schoolSlug,
          type: 'leave_decision',
          title: `Leave request ${dto.status}`,
          body: `${leave.studentName}'s leave request was ${dto.status}${dto.remarks ? `: ${dto.remarks.slice(0, 120)}` : '.'}`,
          relatedEntityId: String(leave._id),
        });
      } catch (err: any) {
        this.logger.warn(`leave_decision notify failed: ${err?.message}`);
      }
    }

    return leave.toObject();
  }
}
