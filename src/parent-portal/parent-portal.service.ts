import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import * as bcrypt from 'bcryptjs';
import { assertStudentAccess, getGuardianStudentIds, ScopedUser } from '../auth/scope.util';
import { notifyGuardiansOfStudents } from '../common/utils/notify-guardians.util';
import { sameGrade, sameSection, gradeMatcher, sectionMatcher, sectionOrWholeGrade } from '../common/utils/class-match.util';
import { idForms } from '../common/utils/id-forms.util';
import { UserRole } from '../auth/roles.enum';
import { UploadService } from '../upload/upload.service';
import { Student, StudentDocument } from '../students/schemas/student.schema';
import { StudentAttendance, StudentAttendanceDocument } from '../students/schemas/student-supporting.schema';
import { Invoice, InvoiceDocument } from '../finance/schemas/finance.schema';
import { MarkEntry, MarkEntryDocument, ReportCard, ReportCardDocument } from '../assessments/schemas/assessment.schema';
import { TermReportCard, TermReportCardDocument } from '../assessments/schemas/term-report-card.schema';
import { BehaviourRecord, BehaviourRecordDocument, TarbiyahAssessment, TarbiyahAssessmentDocument } from '../behaviour/schemas/behaviour.schema';
import {
  PARENT_BEHAVIOUR_RECORD_FIELDS, PARENT_TARBIYAH_FIELDS, projectParentBehaviourRecord, projectParentTarbiyahAssessment, selectOf,
} from './parent-behaviour.projection';
import { projectParentReportCard, projectParentTermReportCard } from './parent-results.projection';
import { Timetable, TimetableDocument } from '../modules/teaching/schemas/timetable.schema';
import { Assignment, AssignmentDocument } from '../modules/teaching/schemas/assignment.schema';
import { AssignmentSubmission, AssignmentSubmissionDocument } from '../modules/teaching/schemas/assignment-submission.schema';
import { ClassDiaryEntry, ClassDiaryEntryDocument } from '../modules/teaching/schemas/class-diary.schema';
import { Staff, StaffDocument } from '../modules/hr/schemas/staff.schema';
import { TeacherProfile, TeacherProfileDocument } from '../modules/teaching/schemas/teacher-profile.schema';
import { Book, BookDocument } from '../modules/academics/schemas/book.schema';
import { BookIssue, BookIssueDocument } from '../modules/academics/schemas/book-issue.schema';
import { DocumentRecord, DocumentRecordDocument } from '../documents/schemas/documents.schema';
import { SchoolEvent, SchoolEventDocument } from '../campus/campus.schema';
import { PTMMeeting, PTMMeetingDocument } from '../modules/teaching/schemas/ptm-meeting.schema';
import { User, UserDocument } from '../modules/organization/schemas/user.schema';
import {
  ConsentRequest, ConsentRequestDocument,
  ConsentResponse, ConsentResponseDocument,
  StudentLeave, StudentLeaveDocument,
} from './schemas/consent-and-leave.schema';
import {
  Notification, NotificationDocument,
  MessageThread, MessageThreadDocument,
  Message, MessageDocument,
} from './schemas/notification-and-message.schema';
import { Syllabus, SyllabusDocument } from '../syllabus/schemas/syllabus.schema';
import { LessonProgress, LessonProgressDocument } from '../syllabus/schemas/lesson-progress.schema';
import { CourseEnrollment, CourseEnrollmentDocument } from '../syllabus/schemas/course-enrollment.schema';
import { computeLessonLock } from '../syllabus/lesson-lock.util';
import { buildCourseVisibilityFilter } from '../syllabus/course-visibility.util';
import { ForumService } from '../syllabus/forum.service';
import { ParentDevice, ParentDeviceDocument } from './schemas/parent-device.schema';
import { AssessmentService } from '../assessments/assessment.service';
import { CertificatesService } from '../modules/certificates/certificates.service';
import { PdfService } from '../pdf/pdf.service';
import { ParentAccessControlService } from '../parent-access-control/parent-access-control.service';
import { ParentFeatureKey } from '../parent-access-control/parent-feature.constants';
import { GamificationService } from '../gamification/gamification.service';
import { QaidaNazraExtrasService } from '../behaviour/qaida-nazra-extras.service';
import { QaidaService } from '../behaviour/qaida.service';
import { NazraService } from '../behaviour/nazra.service';
import { projectParentQaidaReport } from './parent-qaida.projection';
import { projectParentNazraReport } from './parent-nazra.projection';
import { GuidedReadingService, READER_COMPLETION_POINTS } from '../guided-reading/guided-reading.service';

/** Distinct app installs we keep per parent account (a household has a few phones/tablets). */
export const MAX_DEVICES_PER_PARENT = 10;

@Injectable()
export class ParentPortalService {
  constructor(
    @InjectModel(Student.name) private studentModel: Model<StudentDocument>,
    @InjectModel(StudentAttendance.name) private attendanceModel: Model<StudentAttendanceDocument>,
    @InjectModel(Invoice.name) private invoiceModel: Model<InvoiceDocument>,
    @InjectModel(MarkEntry.name) private markModel: Model<MarkEntryDocument>,
    @InjectModel(ReportCard.name) private reportCardModel: Model<ReportCardDocument>,
    @InjectModel(BehaviourRecord.name) private behaviourModel: Model<BehaviourRecordDocument>,
    @InjectModel(TarbiyahAssessment.name) private tarbiyahModel: Model<TarbiyahAssessmentDocument>,
    @InjectModel(Timetable.name) private timetableModel: Model<TimetableDocument>,
    @InjectModel(Assignment.name) private assignmentModel: Model<AssignmentDocument>,
    @InjectModel(AssignmentSubmission.name) private submissionModel: Model<AssignmentSubmissionDocument>,
    @InjectModel(ClassDiaryEntry.name) private classDiaryModel: Model<ClassDiaryEntryDocument>,
    @InjectModel(Staff.name) private staffModel: Model<StaffDocument>,
    @InjectModel(Book.name) private bookModel: Model<BookDocument>,
    @InjectModel(BookIssue.name) private bookIssueModel: Model<BookIssueDocument>,
    @InjectModel(DocumentRecord.name) private documentModel: Model<DocumentRecordDocument>,
    @InjectModel(SchoolEvent.name) private eventModel: Model<SchoolEventDocument>,
    @InjectModel(PTMMeeting.name) private ptmModel: Model<PTMMeetingDocument>,
    @InjectModel(User.name) private userModel: Model<UserDocument>,
    @InjectModel(ConsentRequest.name) private consentRequestModel: Model<ConsentRequestDocument>,
    @InjectModel(ConsentResponse.name) private consentResponseModel: Model<ConsentResponseDocument>,
    @InjectModel(StudentLeave.name) private studentLeaveModel: Model<StudentLeaveDocument>,
    @InjectModel(Notification.name) private notificationModel: Model<NotificationDocument>,
    @InjectModel(MessageThread.name) private threadModel: Model<MessageThreadDocument>,
    @InjectModel(Message.name) private messageModel: Model<MessageDocument>,
    @InjectModel(Syllabus.name) private syllabusModel: Model<SyllabusDocument>,
    @InjectModel(LessonProgress.name) private lessonProgressModel: Model<LessonProgressDocument>,
    @InjectModel(CourseEnrollment.name) private enrollmentModel: Model<CourseEnrollmentDocument>,
    @InjectModel(ParentDevice.name) private deviceModel: Model<ParentDeviceDocument>,
    private assessmentService: AssessmentService,
    private certificatesService: CertificatesService,
    private uploadService: UploadService,
    private pdfService: PdfService,
    private parentAccess: ParentAccessControlService,
    private forumService: ForumService,
    private gamificationService: GamificationService,
    private qaidaNazraExtras: QaidaNazraExtrasService,
    // Assessment Master Settings' parent-facing Term Report Card view -
    // appended at the END, not inserted alongside reportCardModel above, so
    // every existing positional `new ParentPortalService(...)` test
    // construction (several spec files hardcode exact argument indices/
    // counts - see consent-request-results.spec.ts's own comment on this
    // fragility) keeps compiling and passing unchanged.
    @InjectModel(TermReportCard.name) private termReportCardModel: Model<TermReportCardDocument>,
    // Qaida & Nazra progress report - appended last for the same positional-construction reason as above.
    private qaidaService: QaidaService,
    private nazraService: NazraService,
    // Guided Reading student player (Phase 3) - appended last for the same positional-construction reason as above.
    private guidedReadingService: GuidedReadingService,
    // Teacher-id normalisation + class-teacher lookup for getTeachersForStudent - appended last for the same positional-construction reason as above.
    @InjectModel(TeacherProfile.name) private teacherProfileModel: Model<TeacherProfileDocument>,
  ) {}

  // ── Device ping: a real "this parent has the app open" signal ──────
  // Called on every login and every app cold-start. Upserts by
  // (userId, deviceId) so re-pinging the same device just advances
  // lastSeenAt instead of creating duplicates - the count of distinct
  // documents per user is the honest "how many devices this parent
  // actually uses the app on" number.
  async recordDevicePing(userId: string, tenantId: string, dto: { deviceId: string; platform: string; appVersion?: string }) {
    // Input is client-controlled: bounded and shaped here (the body is not DTO-validated), so a parent cannot store arbitrary blobs.
    const deviceId = typeof dto?.deviceId === 'string' ? dto.deviceId.trim() : '';
    if (!deviceId) throw new BadRequestException('deviceId is required');
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(deviceId)) throw new BadRequestException('deviceId is not valid');
    if (!['android', 'ios'].includes(dto.platform)) throw new BadRequestException('platform must be android or ios');
    const appVersion = typeof dto.appVersion === 'string' ? dto.appVersion.trim().slice(0, 32) : undefined;
    if (!Types.ObjectId.isValid(String(userId)) || !Types.ObjectId.isValid(String(tenantId))) throw new BadRequestException('Invalid account context');
    const uid = new Types.ObjectId(String(userId));

    // One row per device of THIS parent in THIS school (both come from the signed token, never from the body). A parent can hold a handful
    // of devices; beyond the cap a new device id is acknowledged but not stored, so the collection cannot be grown without bound.
    const existing = await this.deviceModel.exists({ userId: uid, deviceId });
    if (!existing) {
      const count = await this.deviceModel.countDocuments({ userId: uid });
      if (count >= MAX_DEVICES_PER_PARENT) return { ok: true };
    }
    await this.deviceModel.findOneAndUpdate(
      { userId: uid, deviceId },
      {
        $set: { tenantId: new Types.ObjectId(String(tenantId)), platform: dto.platform, appVersion, lastSeenAt: new Date() },
        $setOnInsert: { firstSeenAt: new Date() },
      },
      { upsert: true, new: true },
    );
    return { ok: true };
  }

  // ── Admin: link a guardian's login to their child/children ─────
  // This is the foundational step - without it, a parent account has
  // no defined relationship to any student, and every endpoint below
  // would have nothing to check against.
  async linkGuardianToStudents(schoolSlug: string, tenantId: string, institutionId: string, email: string, studentIds: string[]) {
    const students = await this.studentModel.find({ _id: { $in: studentIds }, schoolSlug }).lean();
    if (students.length !== studentIds.length) throw new BadRequestException('One or more student ids were not found in this school');

    let user = await this.userModel.findOne({ email: email.toLowerCase().trim(), tenantId });
    let tempPassword: string | undefined;

    if (!user) {
      tempPassword = `Welcome${Math.floor(1000 + Math.random() * 9000)}!`;
      const passwordHash = await bcrypt.hash(tempPassword, 12);
      const guardian = (students[0] as any).guardians?.find((g: any) => g.email === email.toLowerCase().trim());
      user = await this.userModel.create({
        tenantId, institutionId,
        email: email.toLowerCase().trim(),
        passwordHash,
        profile: { firstName: guardian?.name?.split(' ')?.[0] || 'Parent', lastName: guardian?.name?.split(' ')?.slice(1)?.join(' ') || '' },
        primaryRole: 'parent',
        isActive: true,
        guardianOfStudentIds: studentIds.map((id) => new Types.ObjectId(id)),
      });
    } else {
      const existing = (user.guardianOfStudentIds || []).map(String);
      const merged = Array.from(new Set([...existing, ...studentIds]));
      user.guardianOfStudentIds = merged.map((id) => new Types.ObjectId(id));
      await user.save();
    }

    return {
      email: user.email,
      tempPassword,
      guardianOfStudentIds: user.guardianOfStudentIds,
      note: tempPassword ? 'New login created - share this temporary password with the guardian securely.' : 'Existing login updated with the new student link(s).',
    };
  }

  async unlinkGuardianFromStudent(tenantId: string, email: string, studentId: string) {
    const user = await this.userModel.findOne({ email: email.toLowerCase().trim(), tenantId });
    if (!user) throw new NotFoundException('No account found with this email');
    user.guardianOfStudentIds = (user.guardianOfStudentIds || []).filter((id) => String(id) !== String(studentId));
    await user.save();
    return { email: user.email, guardianOfStudentIds: user.guardianOfStudentIds };
  }

  // ── My Students (the Student Selector) ──────────────────────────
  async getMyStudents(requestingUser: ScopedUser, schoolSlug: string) {
    const ids = getGuardianStudentIds(requestingUser);
    if (ids.length === 0) return [];
    const students = await this.studentModel.find({ _id: { $in: ids }, schoolSlug })
      .select('firstName lastName currentGrade currentSection admissionNumber studentId photo status')
      .lean();
    // The web ERP stores the picture as Student.photo (set by
    // POST /students/:id/photo); the app reads it as photoUrl.
    return students.map((s: any) => ({ ...s, admissionNo: s.admissionNumber, photoUrl: s.photo || null }));
  }

  // ── Student Profile ──────────────────────────────────────────────
  async getStudentProfile(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    // Allow-list only: the raw student record also holds national ids,
    // other guardians' CNIC/income/employer, fee/scholarship detail, etc.
    const student: any = await this.studentModel.findOne({ _id: studentId, schoolSlug })
      .select('firstName lastName dateOfBirth gender currentGrade currentSection currentRollNumber admissionNumber houseGroup classTeacher photo status medical.bloodGroup guardians.name guardians.relation guardians.phone guardians.isPrimary')
      .lean();
    if (!student) throw new NotFoundException('Student not found');
    const docs = await this.reportCardModel.db.collection('student_document_records')
      .find({ schoolSlug, studentId: new Types.ObjectId(studentId), isVisibleToParent: true }).project({ label: 1 }).toArray();
    return { ...student, documents: docs.map((d: any) => ({ name: d.label })), photoUrl: student.photo || null };
  }

  async getMedical(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('medical firstName lastName').lean();
    if (!student) throw new NotFoundException('Student not found');
    return (student as any).medical || {};
  }

  async getAcademicDocuments(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('_id').lean();
    if (!student) throw new NotFoundException('Student not found');
    // The web ERP's Documents tab writes student_document_records; only the
    // ones the school marked visible to parents are returned.
    const rows: any[] = await this.reportCardModel.db.collection('student_document_records')
      .find({ schoolSlug, studentId: new Types.ObjectId(studentId), isVisibleToParent: true })
      .sort({ createdAt: -1 }).toArray();
    return Promise.all(rows.map(async (r) => {
      let fileUrl: string | null = null;
      if (r.s3Key) { try { fileUrl = await this.uploadService.getSignedUrl(r.s3Key); } catch { fileUrl = null; } }
      const expired = r.expiryDate && new Date(r.expiryDate) < new Date();
      return {
        _id: r._id, name: r.label, type: r.type, fileUrl, uploadedAt: r.createdAt,
        status: r.verified ? 'verified' : expired ? 'expired' : 'pending',
      };
    }));
  }

  // ── Attendance ────────────────────────────────────────────────
  async getAttendance(studentId: string, requestingUser: ScopedUser, schoolSlug: string, query: any) {
    assertStudentAccess(requestingUser, studentId);
    const filter: any = { studentId: new Types.ObjectId(studentId), schoolSlug };
    if (query.from || query.to) {
      filter.date = {};
      if (query.from) filter.date.$gte = new Date(query.from);
      if (query.to) filter.date.$lte = new Date(query.to);
    }
    return this.attendanceModel.find(filter).sort({ date: -1 }).limit(400).lean();
  }

  // ── Homework ─────────────────────────────────────────────────
  async getHomework(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection campusId').lean();
    if (!student) throw new NotFoundException('Student not found');
    const filter: any = {
      tenantId, gradeLevel: gradeMatcher((student as any).currentGrade), status: { $ne: 'draft' },
      $and: [
        sectionOrWholeGrade((student as any).currentSection),
      ],
    };
    // A student's own campusId is the source of truth for scoping this,
    // not the assignment's - without it, a multi-campus tenant where two
    // campuses happen to name a section the same way ("Grade 5 - A") leaked
    // homework across campuses to any parent whose child's section matched.
    // Assignments created by an owner/admin with no campus carry campusId null - those apply to every campus.
    if ((student as any).campusId) filter.$and.push({ $or: [{ campusId: new Types.ObjectId((student as any).campusId) }, { campusId: null }] });
    const assignments = await this.assignmentModel.find(filter).sort({ dueDate: -1 }).limit(100).lean();
    if (assignments.length === 0) return [];

    const submissions = await this.submissionModel.find({
      tenantId, studentId: new Types.ObjectId(studentId),
      assignmentId: { $in: assignments.map((a) => a._id) },
    }).lean();
    const byAssignment = new Map(submissions.map((s) => [String(s.assignmentId), s]));
    // Merge in this student's own submission status/grade/feedback so the
    // parent sees "submitted / late / graded, scored X/Y" per assignment,
    // not just the bare assignment listing.
    return assignments.map((a) => ({ ...a, mySubmission: byAssignment.get(String(a._id)) || null }));
  }

  async submitHomework(studentId: string, assignmentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string, dto: { textResponse?: string; attachmentS3Keys?: string[] }) {
    assertStudentAccess(requestingUser, studentId);
    if (!dto.textResponse?.trim() && !(dto.attachmentS3Keys || []).length) {
      throw new BadRequestException('Submission needs a written response, an attachment, or both.');
    }
    const assignment = await this.assignmentModel.findOne({ _id: assignmentId, tenantId });
    if (!assignment) throw new NotFoundException('Assignment not found');

    const submission = await this.submissionModel.findOne({ tenantId, assignmentId: assignment._id, studentId: new Types.ObjectId(studentId) });
    if (!submission) throw new NotFoundException('This assignment is not on your child\'s class roster - contact the school if this looks wrong.');
    if (submission.status === 'graded') throw new BadRequestException('This has already been graded and can no longer be resubmitted.');

    const now = new Date();
    const isLate = !!assignment.dueDate && now > assignment.dueDate;
    submission.textResponse = dto.textResponse;
    submission.attachmentS3Keys = dto.attachmentS3Keys || [];
    submission.submittedAt = now;
    submission.isLate = isLate;
    submission.status = isLate ? 'late' : 'submitted';
    await submission.save();

    const [stats] = await this.assignmentModel.db.collection('assignmentSubmissions').aggregate([
      { $match: { assignmentId: assignment._id } },
      { $group: { _id: null, submissionsCount: { $sum: { $cond: [{ $in: ['$status', ['submitted', 'late', 'graded']] }, 1, 0] } } } },
    ]).toArray();
    await this.assignmentModel.updateOne({ _id: assignment._id }, { $set: { submissionsCount: stats?.submissionsCount || 0 } });

    if (assignment.teacherId) {
      const teacher = await this.staffModel.findOne({ _id: assignment.teacherId }).select('userId').lean();
      if ((teacher as any)?.userId) {
        await this.notificationModel.create({
          recipientUserId: (teacher as any).userId, type: 'homework',
          title: `Submission received: ${assignment.title}`,
          body: `${submission.studentName} ${isLate ? 'submitted (late)' : 'submitted'} "${assignment.title}".`,
          relatedEntityId: String(assignment._id), schoolSlug,
        });
      }
    }
    return submission.toObject();
  }

  // ── Class Diary (shared daily classwork/homework log) ──────────
  async getClassDiary(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'school_diary');
    if (access.suspended) return { suspended: true, feature: 'school_diary', reason: access.reason || null };
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection campusId').lean();
    if (!student) throw new NotFoundException('Student not found');
    const filter: any = {
      tenantId, gradeLevel: gradeMatcher((student as any).currentGrade), shared: true,
      $and: [
        sectionOrWholeGrade((student as any).currentSection),
      ],
    };
    if ((student as any).campusId) filter.$and.push({ $or: [{ campusId: new Types.ObjectId((student as any).campusId) }, { campusId: null }] });
    return this.classDiaryModel.find(filter).sort({ diaryDate: -1 }).limit(100).lean();
  }

  /**
   * Binary-download endpoints (PDFs) can't return the usual JSON
   * `{ suspended: true, ... }` shape alongside their headers/bytes - the
   * controller checks this first and, if suspended, sends that JSON
   * response itself instead of ever calling the PDF-generating method.
   */
  async checkFeatureSuspended(schoolSlug: string, requestingUser: ScopedUser, studentId: string, feature: ParentFeatureKey) {
    return this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, feature);
  }

  async downloadClassDiaryPdf(studentId: string, diaryId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection').lean();
    if (!student) throw new NotFoundException('Student not found');
    const entry = await this.classDiaryModel.findOne({ _id: diaryId, tenantId, shared: true }).lean();
    if (!entry) throw new NotFoundException('Class diary entry not found');
    if (!sameGrade((student as any).currentGrade, entry.gradeLevel) ||
        (entry.sectionName && !sameSection((student as any).currentSection, entry.sectionName))) {
      throw new NotFoundException('Class diary entry not found');
    }
    return this.pdfService.generateClassDiaryPdf(schoolSlug, entry, requestingUser.userId || 'parent');
  }

  // ── Learning Resources (from delivered lesson plans covering this student's grade) ──
  async getLearningResources(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection').lean();
    if (!student) throw new NotFoundException('Student not found');
    // LessonPlan lives in the Teaching module's own schema - read via the
    // shared connection directly, same approach as getDatesheet, rather
    // than pulling in that module's whole dependency graph.
    const plans = await this.reportCardModel.db.collection('lessonPlans').find({
      tenantId: new Types.ObjectId(tenantId), gradeLevel: gradeMatcher((student as any).currentGrade),
      ...sectionOrWholeGrade((student as any).currentSection),
      status: 'approved', resources: { $exists: true, $ne: [] },
    }).sort({ planDate: -1 }).limit(50).toArray();
    return plans.map((p: any) => ({
      subject: p.subject, topic: p.topic, planDate: p.planDate, resources: p.resources,
    }));
  }

  // ── LMS: My Courses (published syllabi + this student's own lesson
  // completion state) ─────────────────────────────────────────────
  async getMyCourses(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection campusId').lean();
    if (!student) throw new NotFoundException('Student not found');

    const enrolledSyllabusIds = await this.enrollmentModel
      .find({ tenantId, studentId: new Types.ObjectId(studentId), status: 'active' })
      .distinct('syllabusId');
    const visibilityFilter = buildCourseVisibilityFilter(tenantId, student as any, enrolledSyllabusIds);

    const syllabi = await this.syllabusModel.find(visibilityFilter).sort({ subjectName: 1 }).lean();
    if (syllabi.length === 0) return [];

    const progressRows = await this.lessonProgressModel.find({
      studentId: new Types.ObjectId(studentId), syllabusId: { $in: syllabi.map((s: any) => s._id) },
    }).lean();
    const progressByKey = new Map(progressRows.map((p: any) => [`${p.syllabusId}-${p.unitNo}-${p.topicNo}-${p.lessonNo}`, p]));

    return syllabi.map((s: any) => {
      let totalLessons = 0;
      let completedLessons = 0;
      const units = (s.units || []).map((u: any) => ({
        unitNo: u.unitNo,
        unitName: u.unitName,
        topics: (u.topics || []).map((t: any) => {
          const sortedLessons = (t.lessons || []).slice().sort((a: any, b: any) => a.order - b.order);
          const isCompleted = (lessonNo: number) =>
            progressByKey.get(`${s._id}-${u.unitNo}-${t.topicNo}-${lessonNo}`)?.status === 'completed';
          return {
            topicNo: t.topicNo,
            topicName: t.topicName,
            lessons: sortedLessons.map((l: any, idx: number) => {
              const progress = progressByKey.get(`${s._id}-${u.unitNo}-${t.topicNo}-${l.lessonNo}`);
              const status = progress?.status || 'not_started';
              totalLessons += 1;
              if (status === 'completed') completedLessons += 1;
              const lock = computeLessonLock(l, sortedLessons.slice(0, idx), t.sequentialLessons, isCompleted);
              return {
                lessonNo: l.lessonNo, title: l.title, description: l.description,
                type: l.type, url: l.url, fileUrl: l.fileUrl, fileName: l.fileName,
                status, locked: lock.locked, lockReason: lock.reason,
              };
            }),
          };
        }).filter((t: any) => t.lessons.length > 0),
      })).filter((u: any) => u.topics.length > 0);

      return {
        syllabusId: s._id, subjectName: s.subjectName, teacherName: s.teacherName,
        academicYearLabel: s.academicYearLabel, term: s.term,
        totalLessons, completedLessons,
        completionPct: totalLessons > 0 ? Math.round((completedLessons / totalLessons) * 100) : 0,
        units,
      };
    }).filter((c: any) => c.totalLessons > 0); // a published syllabus with no lessons yet has nothing to show
  }

  // ── Syllabus coverage ─────────────────────────────────────────
  // Every syllabus published for this child's class, with what the
  // teacher has covered so far - topic by topic, with dates. Unlike
  // getMyCourses (online lessons and the child's own progress through
  // them) this needs no lesson content at all: a syllabus that is only
  // units and topics is exactly what most schools publish. Teacher-only
  // fields (notes, who ticked it) are left out.
  async getSyllabus(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection campusId').lean();
    if (!student) throw new NotFoundException('Student not found');

    const enrolledSyllabusIds = await this.enrollmentModel
      .find({ tenantId, studentId: new Types.ObjectId(studentId), status: 'active' })
      .distinct('syllabusId');
    const syllabi = await this.syllabusModel
      .find(buildCourseVisibilityFilter(tenantId, student as any, enrolledSyllabusIds))
      .select('subjectName teacherName academicYearLabel term gradeLevel sectionName publishedAt trackStatus units')
      .sort({ subjectName: 1 })
      .lean();
    return syllabi.map((s: any) => syllabusCoverageView(s));
  }

  // ── LMS Phase 0: "My Learning" hub ──────────────────────────────
  // One combined payload for courses + assignments + quizzes +
  // certificates, instead of a parent/student view having to hit four
  // separate endpoints and stitch them together client-side. Each piece
  // is exactly the existing getMyCourses/getHomework/listMyQuizzes/
  // getIssuedForStudent result, unchanged - this adds no new data or
  // business logic, just one call site for all four.
  async getMyLearning(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const [courses, assignments, quizzes, certificates, reading] = await Promise.all([
      this.getMyCourses(studentId, requestingUser, tenantId, schoolSlug),
      this.getHomework(studentId, requestingUser, tenantId, schoolSlug),
      this.listMyQuizzes(studentId, requestingUser, schoolSlug),
      this.certificatesService.getIssuedForStudent(schoolSlug, studentId),
      this.guidedReadingService.getReadingHome(studentId, schoolSlug),
    ]);
    return { courses, assignments, quizzes, certificates, reading };
  }

  // ── LMS Phase 4: course discussion forum (student/parent side) ──────
  // Gated by the same course-visibility rule as getMyCourses (grade/
  // section match, or an active CourseEnrollment for a 'manual'/elective
  // course) - a student can't read or post into a course's forum they
  // couldn't even see as a course. ForumService itself stays agnostic of
  // this check, same reasoning as its own file header explains.
  private async assertStudentCanAccessCourse(studentId: string, tenantId: string, schoolSlug: string, syllabusId: string) {
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection campusId').lean();
    if (!student) throw new NotFoundException('Student not found');
    const enrolledSyllabusIds = await this.enrollmentModel
      .find({ tenantId, studentId: new Types.ObjectId(studentId), status: 'active' })
      .distinct('syllabusId');
    const visibilityFilter = buildCourseVisibilityFilter(tenantId, student as any, enrolledSyllabusIds);
    const syllabus = await this.syllabusModel.findOne({ _id: syllabusId, ...visibilityFilter }).select('_id').lean();
    if (!syllabus) throw new NotFoundException('Course not found');
  }

  private async studentDisplayName(studentId: string): Promise<string> {
    const student = await this.studentModel.findOne({ _id: studentId }).select('firstName lastName').lean();
    return `${(student as any)?.firstName || ''} ${(student as any)?.lastName || ''}`.trim() || 'Student';
  }

  async listCourseForumThreads(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string, syllabusId: string) {
    assertStudentAccess(requestingUser, studentId);
    await this.assertStudentCanAccessCourse(studentId, tenantId, schoolSlug, syllabusId);
    return this.forumService.listThreads(tenantId, syllabusId);
  }

  async getCourseForumThread(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string, syllabusId: string, threadId: string) {
    assertStudentAccess(requestingUser, studentId);
    await this.assertStudentCanAccessCourse(studentId, tenantId, schoolSlug, syllabusId);
    return this.forumService.getThread(tenantId, threadId);
  }

  async createCourseForumThread(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string, syllabusId: string, dto: { title: string; body: string }) {
    assertStudentAccess(requestingUser, studentId);
    await this.assertStudentCanAccessCourse(studentId, tenantId, schoolSlug, syllabusId);
    const name = await this.studentDisplayName(studentId);
    return this.forumService.createThread(tenantId, schoolSlug, syllabusId, { type: 'student', id: studentId, name }, dto.title, dto.body);
  }

  async createCourseForumReply(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string, syllabusId: string, threadId: string, dto: { body: string }) {
    assertStudentAccess(requestingUser, studentId);
    await this.assertStudentCanAccessCourse(studentId, tenantId, schoolSlug, syllabusId);
    const name = await this.studentDisplayName(studentId);
    return this.forumService.createReply(tenantId, schoolSlug, threadId, { type: 'student', id: studentId, name }, dto.body);
  }

  async deleteCourseForumThread(studentId: string, requestingUser: ScopedUser, tenantId: string, threadId: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.forumService.deleteThread(tenantId, threadId, { author: { type: 'student', id: studentId, name: '' } });
  }

  async deleteCourseForumReply(studentId: string, requestingUser: ScopedUser, tenantId: string, replyId: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.forumService.deleteReply(tenantId, replyId, { author: { type: 'student', id: studentId, name: '' } });
  }

  // ── LMS Phase 5: gamification (parent/student's own view) ────
  async getMyGamificationSummary(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.gamificationService.getStudentSummary(schoolSlug, studentId);
  }

  async getMyClassLeaderboard(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId }).select('currentGrade currentSection').lean();
    return this.gamificationService.getLeaderboard(schoolSlug, {
      grade: (student as any)?.currentGrade, section: (student as any)?.currentSection,
    });
  }

  // ── Qaida/Nazra home recitation log (parent-reported, reference only) ──
  // This is purely a reference log for the school's Qaida/Nazra teacher -
  // a parent logging a home-taught lesson here never touches the official
  // takhtis/paras progress a teacher records (see QaidaNazraExtrasService).
  async getMyHomeRecitationLog(studentId: string, requestingUser: ScopedUser, schoolSlug: string, program?: string) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'qaida_nazra_home_log');
    if (access.suspended) return { suspended: true, feature: 'qaida_nazra_home_log', reason: access.reason || null };
    return this.qaidaNazraExtras.getHomeLog(studentId, schoolSlug, program);
  }

  async logMyHomeRecitationEntry(studentId: string, requestingUser: ScopedUser, schoolSlug: string, guardianName: string, dto: any) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'qaida_nazra_home_log');
    if (access.suspended) return { suspended: true, feature: 'qaida_nazra_home_log', reason: access.reason || null };
    if (!requestingUser.userId) throw new BadRequestException('No guardian account on this request');
    return this.qaidaNazraExtras.logHomeEntry(studentId, schoolSlug, dto, requestingUser.userId, guardianName);
  }

  async deleteMyHomeRecitationEntry(entryId: string, requestingUser: ScopedUser, schoolSlug: string) {
    if (!requestingUser.userId) throw new BadRequestException('No guardian account on this request');
    return this.qaidaNazraExtras.deleteHomeEntry(entryId, schoolSlug, requestingUser.userId);
  }

  async markLessonProgress(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string, dto: { syllabusId: string; unitNo: number; topicNo: number; lessonNo: number; status: string }) {
    assertStudentAccess(requestingUser, studentId);
    if (!['not_started', 'in_progress', 'completed'].includes(dto.status)) {
      throw new BadRequestException('Invalid status');
    }
    const syllabus = await this.syllabusModel.findOne({ _id: dto.syllabusId, tenantId, publishedToStudents: true }).lean();
    if (!syllabus) throw new NotFoundException('Course not found');
    // LMS Phase 1: a 'manual' (elective) course can't be progressed by a
    // student who isn't actually enrolled in it, even if they somehow know
    // its syllabusId - this is the same gate getMyCourses applies to what
    // it lists, enforced again here against direct API calls.
    if ((syllabus as any).enrollmentMode === 'manual') {
      const enrolled = await this.enrollmentModel.exists({
        syllabusId: new Types.ObjectId(dto.syllabusId), studentId: new Types.ObjectId(studentId), status: 'active',
      });
      if (!enrolled) throw new NotFoundException('Course not found');
    }
    const unit = (syllabus.units || []).find((u: any) => u.unitNo === dto.unitNo);
    const topic = unit?.topics?.find((t: any) => t.topicNo === dto.topicNo);
    const lesson = topic?.lessons?.find((l: any) => l.lessonNo === dto.lessonNo);
    if (!lesson) throw new NotFoundException('Lesson not found');

    // LMS Phase 1: a locked lesson (future releaseDate, or an earlier
    // lesson in a sequentialLessons topic not yet completed) can't be
    // progressed - this is what actually enforces pacing; getMyCourses
    // merely reflects it for display.
    const sortedLessons = ((topic as any).lessons || []).slice().sort((a: any, b: any) => a.order - b.order);
    const lessonIdx = sortedLessons.findIndex((l: any) => l.lessonNo === dto.lessonNo);
    const priorProgress = await this.lessonProgressModel.find({
      studentId: new Types.ObjectId(studentId), syllabusId: new Types.ObjectId(dto.syllabusId), unitNo: dto.unitNo, topicNo: dto.topicNo,
    }).lean();
    const isCompleted = (lessonNo: number) => priorProgress.some((p: any) => p.lessonNo === lessonNo && p.status === 'completed');
    const lock = computeLessonLock(lesson, sortedLessons.slice(0, lessonIdx), (topic as any).sequentialLessons, isCompleted);
    if (lock.locked) throw new BadRequestException(lock.reason || 'This lesson is locked.');

    const updated = await this.lessonProgressModel.findOneAndUpdate(
      { studentId: new Types.ObjectId(studentId), syllabusId: new Types.ObjectId(dto.syllabusId), unitNo: dto.unitNo, topicNo: dto.topicNo, lessonNo: dto.lessonNo },
      {
        $set: {
          status: dto.status, completedAt: dto.status === 'completed' ? new Date() : undefined,
          tenantId, schoolSlug,
        },
      },
      { upsert: true, new: true },
    );

    // LMS Phase 3 - check whether this just completed the whole course,
    // and if so auto-issue a completion certificate. Only worth checking
    // on the transition that could possibly complete a course; every
    // other status change can't finish one.
    if (dto.status === 'completed') {
      const totalLessons = (syllabus.units || []).reduce(
        (sum: number, u: any) => sum + (u.topics || []).reduce((s2: number, t: any) => s2 + (t.lessons || []).length, 0), 0,
      );
      let courseJustCompleted = false;
      if (totalLessons > 0) {
        const completedCount = await this.lessonProgressModel.countDocuments({
          studentId: new Types.ObjectId(studentId), syllabusId: new Types.ObjectId(dto.syllabusId), status: 'completed',
        });
        courseJustCompleted = completedCount >= totalLessons;
        if (courseJustCompleted) {
          try {
            await this.certificatesService.autoIssueCourseCompletion(
              schoolSlug, studentId, syllabus.subjectName, syllabus._id, 'System (course completion)',
            );
          } catch {
            // Never let a certificate hiccup (no template configured yet,
            // a transient write error) block the student's own progress
            // from saving - this is a nice-to-have on top of real state,
            // not the other way around.
          }
        }
      }

      // LMS Phase 5 (gamification) - same non-blocking convention as the
      // certificate call just above. "First Step" is awarded the first
      // time this student has EVER completed a lesson, across every
      // course, not per-course - checked by a global count rather than a
      // per-syllabus one.
      try {
        await this.gamificationService.awardPoints(
          schoolSlug, studentId, 10, `Completed: ${lesson.title}`,
          'lesson_completion', `${dto.syllabusId}:${dto.unitNo}:${dto.topicNo}:${dto.lessonNo}`, { tenantId },
        );
        const everCompletedCount = await this.lessonProgressModel.countDocuments({ studentId: new Types.ObjectId(studentId), status: 'completed' });
        if (everCompletedCount === 1) {
          await this.gamificationService.awardBadge(schoolSlug, studentId, 'first_lesson', { tenantId });
        }
        if (courseJustCompleted) {
          await this.gamificationService.awardPoints(
            schoolSlug, studentId, 50, `Completed course: ${syllabus.subjectName}`,
            'course_completion', String(syllabus._id), { tenantId },
          );
          await this.gamificationService.awardBadge(schoolSlug, studentId, 'course_complete', {
            tenantId, sourceType: 'course_completion', sourceId: String(syllabus._id),
          });
        }
      } catch {
        // never let a gamification hiccup block the student's own progress from saving
      }
    }
    return updated;
  }

  // ── Guided Reading: student player (Phase 3) ────────────────────
  async getMyReadingHome(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.guidedReadingService.getReadingHome(studentId, schoolSlug);
  }

  async getMyReader(studentId: string, readerId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.guidedReadingService.getReaderForStudent(readerId, studentId, schoolSlug);
  }

  async completeMyReading(
    studentId: string, readerId: string, requestingUser: ScopedUser, schoolSlug: string,
    tenantId: string, keywordsLookedUp: string[] = [],
  ) {
    assertStudentAccess(requestingUser, studentId);
    const result = await this.guidedReadingService.completeReaderForStudent(readerId, studentId, schoolSlug, keywordsLookedUp);

    // Same non-blocking convention as markLessonProgress's gamification
    // hook above - a points/badge hiccup never blocks the student's own
    // completion from saving.
    if (result.justCompleted) {
      try {
        await this.gamificationService.awardPoints(
          schoolSlug, studentId, READER_COMPLETION_POINTS, `Finished reading: ${result.reader.title}`,
          'reader_completion', String(result.reader._id), { tenantId },
        );
        if (result.completedCount === 1) {
          await this.gamificationService.awardBadge(schoolSlug, studentId, 'first_reader', {
            tenantId, sourceType: 'reader_completion', sourceId: String(result.reader._id),
          });
        }
      } catch {
        // never let a gamification hiccup block the student's own progress from saving
      }
    }
    return result;
  }

  // ── LMS Phase 2: self-paced online quizzes ─────────────────────
  // Thin wrappers around AssessmentService - the grading/auto-mark logic
  // lives there once, shared with the teacher-facing review queue,
  // rather than duplicated here. The only thing Parent Portal adds is
  // the guardian-access check and resolving this student's own
  // grade/section to list what's actually available to them.
  async listMyQuizzes(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'quiz');
    if (access.suspended) return { suspended: true, feature: 'quiz', reason: access.reason || null };
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection campusId').lean();
    if (!student) throw new NotFoundException('Student not found');
    return this.assessmentService.listAvailableQuizzes(schoolSlug, studentId, (student as any).currentGrade, (student as any).currentSection, (student as any).campusId);
  }

  async startQuiz(studentId: string, requestingUser: ScopedUser, schoolSlug: string, dto: { assessmentId: string; subject: string }) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'quiz');
    if (access.suspended) return { suspended: true, feature: 'quiz', reason: access.reason || null };
    return this.assessmentService.startQuizAttempt(schoolSlug, studentId, dto);
  }

  async submitQuiz(studentId: string, requestingUser: ScopedUser, schoolSlug: string, attemptId: string, answers: { questionId: string; selectedOptionIndex?: number; textAnswer?: string }[]) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'quiz');
    if (access.suspended) return { suspended: true, feature: 'quiz', reason: access.reason || null };
    return this.assessmentService.submitQuizAttempt(schoolSlug, studentId, attemptId, answers);
  }

  // ── Results ──────────────────────────────────────────────────
  async getResults(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'academic_progress_report');
    if (access.suspended) return { suspended: true, feature: 'academic_progress_report', reason: access.reason || null };
    const [cards, settings] = await Promise.all([
      this.reportCardModel.find({ studentId: new Types.ObjectId(studentId), schoolSlug, published: true }).sort({ createdAt: -1 }).lean(),
      this.assessmentService.getVisibilitySettings(schoolSlug),
    ]);
    // Assessment Master Settings' parent-visibility allowlist (see
    // parent-results.projection.ts) - previously the full ReportCard
    // document went straight to the parent app with zero filtering,
    // including classPosition/totalStudents regardless of any setting.
    return cards.map((c) => projectParentReportCard(c, settings as any));
  }

  // ── Term Report Cards (whole-term, comprehensive) ───────────────
  // Previously no parent-facing path existed for TermReportCard at all -
  // generateTermReportCards/publishTermReportCards only ever fed the
  // staff-facing Results tab.
  async getTermReportCards(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'academic_progress_report');
    if (access.suspended) return { suspended: true, feature: 'academic_progress_report', reason: access.reason || null };
    const [cards, settings] = await Promise.all([
      this.termReportCardModel.find({ studentId: new Types.ObjectId(studentId), schoolSlug, published: true }).sort({ createdAt: -1 }).lean(),
      this.assessmentService.getVisibilitySettings(schoolSlug),
    ]);
    return cards.map((c) => projectParentTermReportCard(c, settings as any));
  }

  /** Same PDF the web's Assessments > Results screen downloads (PdfService.generateExamReportCardPdf), gated to this parent's own child and published results. */
  async downloadResultPdf(studentId: string, reportCardId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    if (!Types.ObjectId.isValid(reportCardId)) throw new NotFoundException('Result not found');
    const card: any = await this.reportCardModel.findOne({
      _id: new Types.ObjectId(reportCardId), studentId: new Types.ObjectId(studentId), schoolSlug, published: true,
    }).select('assessmentId').lean();
    if (!card) throw new NotFoundException('Result not found');
    return this.pdfService.generateExamReportCardPdf(
      schoolSlug, { assessmentId: String(card.assessmentId), studentId }, requestingUser.userId || 'parent');
  }

  // ── Qaida & Tajweed progress report ───────────────────────────
  // Same data as the web's Qaida tracker report (QaidaService.getReportData), projected to a parent-safe shape. A child with no Qaida
  // record yet, or one the teacher hasn't shared via the Share-with-Parent toggle, is a normal state, not an error: `{ recorded: false }`.
  async getQaidaReport(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'qaida_nazra_report');
    if (access.suspended) return { suspended: true, feature: 'qaida_nazra_report', reason: access.reason || null };
    // Tenant check: the guardian link is by id only; the child must also belong to this school.
    if (!(await this.studentModel.exists({ _id: new Types.ObjectId(studentId), schoolSlug }))) throw new NotFoundException('Student not found');
    const shared = await this.qaidaService.getParentVisibleProgress(studentId, schoolSlug);
    if (!shared) return { recorded: false };
    return { recorded: true, ...projectParentQaidaReport(await this.qaidaService.getReportData(studentId, schoolSlug)) };
  }

  /** The same PDF the web's Qaida tracker downloads (PdfService.generateQaidaReport). */
  async downloadQaidaPdf(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    if (!(await this.studentModel.exists({ _id: new Types.ObjectId(studentId), schoolSlug }))) throw new NotFoundException('Student not found');
    if (!(await this.qaidaService.getParentVisibleProgress(studentId, schoolSlug))) throw new NotFoundException('Report not shared yet');
    return this.pdfService.generateQaidaReport(schoolSlug, { studentId } as any, requestingUser.userId || 'parent');
  }

  // ── Nazra Qur'an progress report ─────────────────────────────
  // Mirrors getQaidaReport above: same feature key, same parentShared gate, same "unshared looks identical to absent" convention.
  async getNazraReport(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'qaida_nazra_report');
    if (access.suspended) return { suspended: true, feature: 'qaida_nazra_report', reason: access.reason || null };
    if (!(await this.studentModel.exists({ _id: new Types.ObjectId(studentId), schoolSlug }))) throw new NotFoundException('Student not found');
    const shared = await this.nazraService.getParentVisibleProgress(studentId, schoolSlug);
    if (!shared) return { recorded: false };
    return { recorded: true, ...projectParentNazraReport(await this.nazraService.getReportData(studentId, schoolSlug)) };
  }

  // ── Dues ─────────────────────────────────────────────────────
  async getDues(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.invoiceModel.find({ studentId: new Types.ObjectId(studentId), schoolSlug, isDeleted: { $ne: true }, status: { $in: ['sent', 'partial', 'overdue', 'paid'] } }).sort({ createdAt: -1 }).lean();
  }

  // ── Behaviour & Tarbiyah ──────────────────────────────────────
  async getBehaviourAndTarbiyah(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const access = await this.parentAccess.checkFeature(schoolSlug, requestingUser, studentId, 'tarbiyah_report');
    if (access.suspended) return { suspended: true, feature: 'tarbiyah_report', reason: access.reason || null };
    const sid = new Types.ObjectId(studentId);
    // Tenant check: the guardian link above is by id only; the child must also belong to this school.
    if (!(await this.studentModel.exists({ _id: sid, schoolSlug }))) throw new NotFoundException('Student not found');
    const db = this.reportCardModel.db;
    const [records, notes, tarbiyah, settings]: any[] = await Promise.all([
      // Explicit allowlist (parent-behaviour.projection.ts): staff-only fields (witnesses, follow-up/resolution
      // notes, reporter ids, attachments, severity, consequence...) are never selected, never sent.
      this.behaviourModel.find({ studentId: sid, schoolSlug }).select(selectOf(PARENT_BEHAVIOUR_RECORD_FIELDS)).sort({ date: -1 }).limit(50).lean(),
      // Teacher notes from the web's Teaching > Behaviour tab (a separate
      // collection from behaviour_records) - only ones the teacher flagged
      // as notified to the parent.
      db.collection('behaviourNotes').find({ studentId: sid, parentNotified: true }).sort({ incidentDate: -1 }).limit(50).toArray(),
      // Only assessments the school explicitly shared with parents.
      this.tarbiyahModel.find({ studentId: sid, schoolSlug, parentShared: true })
        .select(selectOf(PARENT_TARBIYAH_FIELDS)).sort({ assessmentDate: -1 }).limit(20).lean(),
      db.collection('character_program_settings').findOne({ schoolSlug }),
    ]);

    const min = settings?.ratingScale?.min ?? 1;
    const max = settings?.ratingScale?.max ?? 5;
    const names = new Map<string, string>((settings?.characteristics || []).map((c: any) => [c.key, c.nameEn]));
    const pct = (score: number) => Math.round(Math.max(0, Math.min(100, ((score - min) / ((max - min) || 1)) * 100)));
    const assessments = tarbiyah.map(projectParentTarbiyahAssessment).map((a: any) => ({
      ...a,
      ratingScale: { min, max },
      programName: settings?.moduleDisplayName || 'Tarbiyah',
      traits: (a.traits || []).map((t: any) => ({ ...t, traitName: names.get(t.traitKey) || null, percentage: pct(t.score) })),
    }));

    const noteRecords = notes.map((n: any) => ({
      _id: n._id, title: n.type === 'positive' ? 'Positive note' : n.type === 'resolved' ? 'Resolved' : n.type === 'serious' ? 'Serious concern' : 'Concern',
      description: n.note, date: n.incidentDate, actionTaken: n.actionTaken, source: 'teacher_note',
      type: n.type === 'positive' ? 'positive' : n.type === 'resolved' ? 'neutral' : 'negative',
      points: n.type === 'positive' ? 1 : n.type === 'resolved' ? 0 : -1,
    }));
    const behaviourRecords = [...records.map(projectParentBehaviourRecord), ...noteRecords]
      .sort((a: any, b: any) => new Date(b.date).getTime() - new Date(a.date).getTime());
    return { behaviourRecords, tarbiyahAssessments: assessments };
  }

  // ── Timetable ─────────────────────────────────────────────────
  async getTimetable(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection').lean();
    if (!student) throw new NotFoundException('Student not found');
    return this.timetableModel.findOne({
      tenantId, gradeLevel: gradeMatcher((student as any).currentGrade), sectionName: sectionMatcher((student as any).currentSection), status: 'active',
    }).lean();
  }

  // ── Datesheet (from the Assessments collection covering the student's grade) ──
  async getDatesheet(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection campusId').lean();
    if (!student) throw new NotFoundException('Student not found');
    // Assessment itself lives in the assessments module's own schema -
    // read via the shared connection's collection directly rather than
    // pulling in that whole module's dependency graph for one read.
    return this.reportCardModel.db.collection('assessments').find({
      schoolSlug, grade: gradeMatcher((student as any).currentGrade), status: { $in: ['scheduled', 'ongoing'] },
      $and: [
        { $or: [{ section: sectionMatcher((student as any).currentSection) }, { section: null }, { section: '' }, { section: { $exists: false } }] },
        ...((student as any).campusId ? [{ $or: [{ campusId: (student as any).campusId }, { campusId: new Types.ObjectId(String((student as any).campusId)) }, { campusId: null }, { campusId: { $exists: false } }] }] : []),
      ],
    }).sort({ startDate: 1 }).toArray();
  }

  // ── Library ──────────────────────────────────────────────────
  async getLibrary(studentId: string, requestingUser: ScopedUser, tenantId: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.bookIssueModel.find({ tenantId, borrowerType: 'student', borrowerId: new Types.ObjectId(studentId) }).sort({ issueDate: -1 }).lean();
  }

  // ── Guardian context: the grades/campuses/ids this parent's children are in ──
  private async guardianScope(requestingUser: ScopedUser, schoolSlug: string) {
    // A student's own login (student portal) is scoped to that one student.
    const ids = isStudentUser(requestingUser)
      ? [String((requestingUser as any).linkedStudentId || '')].filter(Boolean)
      : getGuardianStudentIds(requestingUser);
    const kids = ids.length
      ? await this.studentModel.find({ _id: { $in: ids }, schoolSlug }).select('currentGrade currentSection campusId').lean()
      : [];
    return {
      ids,
      grades: Array.from(new Set(kids.map((k: any) => k.currentGrade).filter(Boolean))) as string[],
      campusIds: Array.from(new Set(kids.map((k: any) => k.campusId && String(k.campusId)).filter(Boolean))) as string[],
    };
  }

  // ── Circulars ────────────────────────────────────────────────
  // Source of truth is the `circulars` collection the web ERP publishes to
  // (School Calendar module) - not the old Documents-tagged-circular path.
  // Only published circulars that target parents AND actually reach one of
  // this guardian's children are returned.
  async getCirculars(schoolSlug: string, requestingUser: ScopedUser) {
    const { ids, grades, campusIds } = await this.guardianScope(requestingUser, schoolSlug);
    const userId = String((requestingUser as any)?.userId || '');
    const rows: any[] = await this.reportCardModel.db.collection('circulars')
      .find({ schoolSlug, status: 'published', 'audience.roles': audienceRole(requestingUser) })
      .sort({ publishedAt: -1, createdAt: -1 }).limit(100).toArray();

    const reaches = (c: any) => {
      const a = c.audience || {};
      switch (a.scope) {
        case 'campus': return !a.campusId || campusIds.includes(String(a.campusId));
        case 'grade': return (a.gradeLevels || []).some((g: string) => grades.some((mine) => sameGrade(g, mine)));
        case 'individual':
          return (a.individualStudentIds || []).some((id: string) => ids.includes(String(id)))
            || (a.userIds || []).map(String).includes(userId);
        default: return true; // 'school'
      }
    };

    const acks: any[] = userId && Types.ObjectId.isValid(userId)
      ? await this.reportCardModel.db.collection('circular_acknowledgments')
          .find({ userId: new Types.ObjectId(userId), circularId: { $in: rows.map((r) => r._id) } }).toArray()
      : [];
    const acked = new Set(acks.map((x) => String(x.circularId)));

    const circulars = rows.filter(reaches).map((c) => ({
      _id: c._id,
      title: c.title,
      body: String(c.body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
      category: c.category || 'other',
      priority: c.priority || 'normal',
      attachmentUrls: c.attachmentUrls || [],
      requiresAcknowledgment: !!c.requiresAcknowledgment,
      acknowledged: acked.has(String(c._id)),
      effectiveDate: c.publishedAt || c.createdAt,
      createdAt: c.createdAt,
    }));

    // Keep anything published the legacy way (Documents tagged circular) visible too.
    const legacy = await this.documentModel.find({ schoolSlug, category: 'circular', status: 'active', visibility: 'public' }).sort({ createdAt: -1 }).limit(50).lean();
    return [...circulars, ...legacy.map((d: any) => ({ ...d, body: d.description || '' }))]
      .sort((x: any, y: any) => new Date(y.effectiveDate || y.createdAt).getTime() - new Date(x.effectiveDate || x.createdAt).getTime());
  }

  async acknowledgeCircular(circularId: string, requestingUser: ScopedUser, schoolSlug: string, userName: string) {
    const userId = String((requestingUser as any)?.userId || '');
    const circular = await this.reportCardModel.db.collection('circulars').findOne({ _id: new Types.ObjectId(circularId), schoolSlug, status: 'published', 'audience.roles': audienceRole(requestingUser) });
    if (!circular) throw new NotFoundException('Circular not found');
    await this.reportCardModel.db.collection('circular_acknowledgments').updateOne(
      { circularId: circular._id, userId: new Types.ObjectId(userId) },
      { $set: { userName, acknowledgedAt: new Date(), schoolSlug } },
      { upsert: true },
    );
    return { acknowledged: true };
  }

  // ── Events Calendar ──────────────────────────────────────────
  // Source of truth is `calendar_events` (what the web ERP's School
  // Calendar writes), plus exam windows and term dates the web calendar
  // also derives. School-wide fee-due aggregates are deliberately NOT
  // included - a parent only sees their own child's dues via /dues.
  // Output is normalised to the shape the app renders (category/venue).
  async getEvents(schoolSlug: string, query: any, requestingUser: ScopedUser) {
    const from = query.from ? new Date(query.from) : new Date(new Date().getFullYear(), 0, 1);
    const to = query.to ? new Date(query.to) : new Date(new Date().getFullYear() + 1, 0, 1);
    const { grades, campusIds } = await this.guardianScope(requestingUser, schoolSlug);
    const db = this.reportCardModel.db;

    const toCategory = (type: string) => ({
      holiday: 'holiday', public_holiday: 'holiday', half_day: 'holiday',
      exam: 'exam', event: 'academic', training: 'academic', admission_deadline: 'other',
    } as Record<string, string>)[type] || 'other';

    const manual: any[] = await db.collection('calendar_events')
      .find({ schoolSlug, startDate: { $lte: to }, endDate: { $gte: from } }).sort({ startDate: 1 }).toArray();
    const manualEvents = manual
      .filter((e) => (!e.campusId || campusIds.includes(String(e.campusId)))
        && (!(e.gradeLevels || []).length || e.gradeLevels.some((g: string) => grades.some((mine) => sameGrade(g, mine)))))
      .map((e) => ({ ...e, category: toCategory(e.type), source: 'calendar' }));

    const exams: any[] = grades.length ? await db.collection('assessments').find({
      schoolSlug, $and: [{ $or: grades.map((g) => ({ grade: gradeMatcher(g) })) }], type: { $in: ['mid_term', 'final_exam', 'unit_test'] },
      status: { $ne: 'cancelled' }, startDate: { $lte: to },
      $or: [{ endDate: { $gte: from } }, { endDate: null, startDate: { $gte: from } }],
    }).toArray() : [];
    const examEvents = exams.map((a) => ({
      _id: `exam-${a._id}`, title: a.title, type: 'exam', category: 'exam',
      description: `${String(a.type).replace(/_/g, ' ')} - Grade ${a.grade}${a.section ? ` ${a.section}` : ''}`,
      startDate: a.startDate, endDate: a.endDate || a.startDate, allDay: true, source: 'assessments',
    }));

    const years: any[] = await db.collection('academic_years')
      .find({ schoolSlug, startDate: { $lte: to }, endDate: { $gte: from } }).toArray();
    const termEvents: any[] = [];
    for (const y of years) for (const t of y.terms || []) {
      if (new Date(t.startDate) > to || new Date(t.endDate) < from) continue;
      termEvents.push({
        _id: `term-${y._id}-${t._id}`, title: `${t.name} (${y.name})`, description: 'Academic term',
        type: 'academic_term', category: 'academic', startDate: t.startDate, endDate: t.endDate, allDay: true, source: 'academics',
      });
    }

    // Legacy campus-module events, still shown if any exist for parents.
    const legacy = await this.eventModel.find({
      schoolSlug, audience: { $in: ['all', isStudentUser(requestingUser) ? 'students' : 'parents'] }, status: { $ne: 'cancelled' },
      startDate: { $gte: from, $lte: to },
    }).lean();

    return [...manualEvents, ...examEvents, ...termEvents, ...legacy]
      .sort((a: any, b: any) => new Date(a.startDate).getTime() - new Date(b.startDate).getTime());
  }

  // ── PTM ──────────────────────────────────────────────────────
  async getPTMHistory(studentId: string, requestingUser: ScopedUser, tenantId: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.ptmModel.find({ tenantId, studentId: new Types.ObjectId(studentId) }).sort({ scheduledDate: -1 }).lean();
  }

  /** Teachers who actually teach this student's class (the choices for a PTM request). Same list the message composer uses. */
  async getPTMTeachers(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.getTeachersForStudent(studentId, tenantId, schoolSlug);
  }

  /** Teachers a parent may message: the families' child's timetable teachers plus the section's class teacher. */
  async getMessageableTeachers(studentId: string, requestingUser: ScopedUser, tenantId: string, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.getTeachersForStudent(studentId, tenantId, schoolSlug);
  }

  /**
   * Single source of truth for "which teachers belong to this student". Sources: the class's active timetable (periods and
   * split-group legs) and the section's class teacher (TeacherProfile). Every id is normalised to Staff._id (a timetable may
   * hold a TeacherProfile._id, mapped through TeacherProfile.staffId), inactive staff are dropped and duplicates merged.
   * Sorted class teacher first, then by name. Callers must have run assertStudentAccess already.
   */
  async getTeachersForStudent(studentId: string, tenantId: string, schoolSlug: string): Promise<Array<{ teacherId: string; teacherName: string; subjects: string[]; isClassTeacher: boolean }>> {
    const student: any = await this.studentModel.findOne({ _id: studentId, schoolSlug }).select('currentGrade currentSection').lean();
    if (!student) throw new NotFoundException('Student not found');
    const tt: any = await this.timetableModel.findOne({
      tenantId, gradeLevel: gradeMatcher(student.currentGrade), sectionName: sectionMatcher(student.currentSection), status: 'active',
    }).lean();

    // raw timetable id -> { subjects, name from the timetable }
    const raw = new Map<string, { subjects: Set<string>; name: string }>();
    for (const p of tt?.periods || []) {
      const legs = p.splitGroups?.length ? p.splitGroups : [p];
      for (const l of legs) {
        if (!l.teacherId) continue;
        const key = String(l.teacherId);
        const e = raw.get(key) || { subjects: new Set<string>(), name: l.teacherName || '' };
        if (p.subject) e.subjects.add(p.subject);
        raw.set(key, e);
      }
    }

    const validOid = (v: any) => Types.ObjectId.isValid(String(v));
    const rawIds = Array.from(raw.keys()).filter(validOid);
    const staffById = new Map<string, any>();
    const addStaff = (rows: any[]) => rows.forEach((r) => staffById.set(String(r._id), r));
    if (rawIds.length) addStaff(await this.staffModel.find({ _id: { $in: rawIds }, tenantId }).select('firstName lastName userId isActive').lean() as any[]);

    // timetable ids that are not Staff ids may be TeacherProfile ids: map them to the profile's Staff
    const toStaff = new Map<string, string>(); // raw id -> Staff._id
    for (const id of rawIds) if (staffById.has(id)) toStaff.set(id, id);
    const unresolved = rawIds.filter((id) => !staffById.has(id));
    if (unresolved.length && this.teacherProfileModel) {
      const profiles: any[] = await this.teacherProfileModel.find({ _id: { $in: unresolved }, tenantId }).select('staffId').lean() as any[];
      const need = profiles.map((p) => String(p.staffId)).filter((id) => validOid(id) && !staffById.has(id));
      if (need.length) addStaff(await this.staffModel.find({ _id: { $in: need }, tenantId }).select('firstName lastName userId isActive').lean() as any[]);
      for (const p of profiles) if (p.staffId && staffById.has(String(p.staffId))) toStaff.set(String(p._id), String(p.staffId));
    }

    const merged = new Map<string, { subjects: Set<string>; fallbackName: string; isClassTeacher: boolean }>();
    for (const [rawId, e] of raw) {
      const sid = toStaff.get(rawId);
      if (!sid) continue; // neither a Staff nor a TeacherProfile id: cannot be messaged
      const m = merged.get(sid) || { subjects: new Set<string>(), fallbackName: e.name, isClassTeacher: false };
      e.subjects.forEach((x) => m.subjects.add(x));
      merged.set(sid, m);
    }

    // the section's class teacher (mirrors staff-portal: classTeacherAssignments, else the legacy singular fields)
    if (this.teacherProfileModel) {
      const g = gradeMatcher(student.currentGrade), sec = sectionMatcher(student.currentSection);
      const ctProfiles: any[] = await this.teacherProfileModel.find({
        tenantId, isClassTeacher: true,
        $or: [
          { classTeacherAssignments: { $elemMatch: { gradeName: g, sectionName: sec } } },
          { classTeacherOfGradeName: g, classTeacherOfSectionName: sec },
        ],
      }).select('staffId').lean() as any[];
      const need = ctProfiles.map((p) => String(p.staffId)).filter((id) => validOid(id) && !staffById.has(id));
      if (need.length) addStaff(await this.staffModel.find({ _id: { $in: need }, tenantId }).select('firstName lastName userId isActive').lean() as any[]);
      for (const p of ctProfiles) {
        const sid = String(p.staffId);
        if (!staffById.has(sid)) continue;
        const m = merged.get(sid) || { subjects: new Set<string>(), fallbackName: '', isClassTeacher: false };
        m.isClassTeacher = true;
        merged.set(sid, m);
      }
    }

    const out: Array<{ teacherId: string; teacherName: string; subjects: string[]; isClassTeacher: boolean }> = [];
    for (const [sid, m] of merged) {
      const st = staffById.get(sid);
      if (!st || st.isActive === false) continue;
      const name = `${st.firstName || ''} ${st.lastName || ''}`.trim() || m.fallbackName;
      out.push({ teacherId: sid, teacherName: name, subjects: Array.from(m.subjects), isClassTeacher: m.isClassTeacher });
    }
    return out.sort((a, b) => Number(b.isClassTeacher) - Number(a.isClassTeacher) || a.teacherName.localeCompare(b.teacherName));
  }

  /**
   * A parent asks for a meeting. Creates the same PTMMeeting row the web
   * ERP's PTM board lists (status 'requested', so staff can confirm /
   * reschedule it there) and notifies the teacher plus the school admins.
   */
  async requestPTM(
    studentId: string, requestingUser: ScopedUser, tenantId: string, institutionId: string, schoolSlug: string,
    parentName: string, dto: { teacherId: string; scheduledDate: string; startTime?: string; endTime?: string; reason?: string },
  ) {
    assertStudentAccess(requestingUser, studentId);
    if (!dto?.teacherId || !dto?.scheduledDate) throw new BadRequestException('Choose a teacher and a preferred date.');
    const when = new Date(dto.scheduledDate);
    if (isNaN(when.getTime())) throw new BadRequestException('Invalid date.');
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    if (when < startOfToday) throw new BadRequestException('Preferred date cannot be in the past.');

    const [student, teacher]: any[] = await Promise.all([
      this.studentModel.findOne({ _id: studentId, schoolSlug }).lean(),
      this.staffModel.findOne({ _id: dto.teacherId, tenantId }).lean(),
    ]);
    if (!student) throw new NotFoundException('Student not found');
    if (!teacher) throw new NotFoundException('Teacher not found');

    const duplicate = await this.ptmModel.findOne({
      tenantId, studentId: new Types.ObjectId(studentId), teacherId: new Types.ObjectId(dto.teacherId),
      status: { $in: ['requested', 'confirmed'] }, scheduledDate: { $gte: startOfToday },
    }).lean();
    if (duplicate) throw new BadRequestException('You already have an open meeting request with this teacher for this child.');

    const guardian = student.guardians?.find((g: any) => g.isPrimary) || student.guardians?.[0];
    const year: any = await this.reportCardModel.db.collection('academic_years').findOne({ schoolSlug, isCurrent: true });
    const studentName = `${student.firstName || ''} ${student.lastName || ''}`.trim();
    const meeting = await this.ptmModel.create({
      tenantId, institutionId: institutionId || student.institutionId,
      campusId: student.campusId ? (() => { try { return new Types.ObjectId(student.campusId); } catch { return null; } })() : null,
      studentId, studentName, gradeLevel: student.currentGrade, sectionName: student.currentSection,
      teacherId: dto.teacherId, teacherName: `${teacher.firstName || ''} ${teacher.lastName || ''}`.trim(),
      scheduledDate: when, startTime: dto.startTime, endTime: dto.endTime,
      guardianName: guardian?.name || parentName, guardianPhone: guardian?.phone, guardianEmail: guardian?.email,
      status: 'requested', academicYear: year?.name || `${when.getFullYear()}`,
      discussionPoints: dto.reason?.trim() ? [dto.reason.trim()] : [],
      requestedBy: `${parentName} (parent app)`,
    } as any);

    const title = 'Parent requested a meeting';
    const body = `${parentName} requested a meeting about ${studentName} on ${when.toDateString()}${dto.startTime ? ' at ' + dto.startTime : ''}.${dto.reason ? ' Reason: ' + dto.reason.trim() : ''}`;
    const recipients = new Set<string>();
    if (teacher.userId) recipients.add(String(teacher.userId));
    const admins = await this.userModel.find({
      tenantId, isActive: { $ne: false },
      primaryRole: { $in: ['admin', 'principal', 'vice_principal', 'academic_coordinator', 'institution_owner'] },
    }).select('_id').lean();
    for (const a of admins) recipients.add(String((a as any)._id));
    if (recipients.size) {
      await this.notificationModel.insertMany(Array.from(recipients).map((uid) => ({
        recipientUserId: new Types.ObjectId(uid), type: 'ptm', title, body,
        relatedEntityId: String(meeting._id), schoolSlug,
      })));
    }
    return meeting.toObject();
  }

  async cancelPTMRequest(studentId: string, meetingId: string, requestingUser: ScopedUser, tenantId: string, parentName: string) {
    assertStudentAccess(requestingUser, studentId);
    const m = await this.ptmModel.findOneAndUpdate(
      { _id: meetingId, tenantId, studentId: new Types.ObjectId(studentId), status: { $in: ['requested', 'confirmed'] } },
      { $set: { status: 'cancelled', cancelledReason: 'Cancelled by parent', cancelledBy: parentName } }, { new: true },
    );
    if (!m) throw new NotFoundException('Meeting not found or can no longer be cancelled');
    return m;
  }

  // ── Consent ──────────────────────────────────────────────────
  async getConsentRequests(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    const [requests, responses] = await Promise.all([
      this.consentRequestModel.find({ schoolSlug, isActive: true, studentIds: new Types.ObjectId(studentId) }).sort({ createdAt: -1 }).lean(),
      this.consentResponseModel.find({ schoolSlug, studentId: new Types.ObjectId(studentId) }).lean(),
    ]);
    const responseMap = new Map(responses.map((r: any) => [String(r.consentRequestId), r]));
    return requests.map((r: any) => ({ ...r, response: responseMap.get(String(r._id)) || null }));
  }

  // ── Consent management (school side) ─────────────────────────
  // Targets explicit students, or a whole grade (optionally one section),
  // or the entire school; guardians of every targeted student get an
  // in-app notification and see it under Consent in the parent app.
  async createConsentRequest(
    schoolSlug: string, createdBy: string,
    dto: { title: string; description: string; category?: string; dueDate?: string; studentIds?: string[]; grades?: string[]; section?: string; allStudents?: boolean; attachments?: string[] },
  ) {
    if (!dto?.title?.trim() || !dto?.description?.trim()) throw new BadRequestException('Title and description are required.');
    const filter: any = { schoolSlug, status: { $nin: ['left', 'graduated', 'withdrawn', 'transferred'] } };
    if (dto.studentIds?.length) filter._id = { $in: dto.studentIds };
    else if (dto.grades?.length) {
      filter.$and = [{ $or: dto.grades.map((g) => ({ currentGrade: gradeMatcher(g) })) }];
      if (dto.section) filter.$and.push({ currentSection: sectionMatcher(dto.section) });
    } else if (!dto.allStudents) throw new BadRequestException('Choose students, grades, or the whole school.');
    const students = await this.studentModel.find(filter).select('_id').lean();
    if (!students.length) throw new BadRequestException('No students matched this selection.');
    const due = dto.dueDate ? new Date(dto.dueDate) : undefined;
    if (due && isNaN(due.getTime())) throw new BadRequestException('Invalid due date.');

    const request = await this.consentRequestModel.create({
      title: dto.title.trim(), description: dto.description.trim(), category: dto.category || 'other',
      dueDate: due, studentIds: students.map((s: any) => s._id),
      attachments: (dto.attachments || []).filter(Boolean), createdBy, schoolSlug,
    });
    // The description can be rich-text HTML (bold/lists/etc from the admin's
    // editor) - the notification feed renders plain text only, so strip
    // markup here rather than dumping raw tags into a guardian's inbox.
    const plainBody = request.description.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140);
    await notifyGuardiansOfStudents(this.reportCardModel.db, students.map((s: any) => s._id), {
      schoolSlug, type: 'consent', title: `Consent needed: ${request.title}`,
      body: plainBody, relatedEntityId: String(request._id),
    });
    return { ...request.toObject(), studentCount: students.length };
  }

  async listConsentRequests(schoolSlug: string) {
    const requests: any[] = await this.consentRequestModel.find({ schoolSlug }).sort({ createdAt: -1 }).limit(100).lean();
    const counts: any[] = await this.consentResponseModel.aggregate([
      { $match: { schoolSlug, consentRequestId: { $in: requests.map((r) => r._id) } } },
      { $group: { _id: { r: '$consentRequestId', d: '$decision' }, n: { $sum: 1 } } },
    ]);
    return requests.map((r) => {
      const granted = counts.find((c) => String(c._id.r) === String(r._id) && c._id.d === 'granted')?.n || 0;
      const declined = counts.find((c) => String(c._id.r) === String(r._id) && c._id.d === 'declined')?.n || 0;
      const total = (r.studentIds || []).length;
      return { ...r, studentIds: undefined, total, granted, declined, pending: Math.max(0, total - granted - declined) };
    });
  }

  // Full per-student/per-guardian breakdown for one consent request - who
  // granted, who declined, who hasn't responded yet, by whom and when - the
  // admin-facing "Results" view (and its PDF export), as opposed to
  // listConsentRequests' aggregate counts used for the list screen.
  async getConsentRequestResults(schoolSlug: string, id: string) {
    const request: any = await this.consentRequestModel.findOne({ _id: id, schoolSlug }).lean();
    if (!request) throw new NotFoundException('Consent request not found');

    const [students, responses] = await Promise.all([
      this.studentModel.find({ _id: { $in: request.studentIds || [] } })
        .select('firstName lastName currentGrade currentSection currentRollNumber').lean(),
      this.consentResponseModel.find({ schoolSlug, consentRequestId: id }).lean(),
    ]);
    const responseMap = new Map(responses.map((r: any) => [String(r.studentId), r]));

    const students2 = students.map((s: any) => {
      const r: any = responseMap.get(String(s._id));
      return {
        studentId: String(s._id),
        studentName: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
        rollNumber: s.currentRollNumber || '',
        grade: s.currentGrade || '',
        section: s.currentSection || '',
        decision: r?.decision || 'pending',
        respondedByName: r?.respondedByName || null,
        respondedAt: r?.createdAt || null,
        notes: r?.notes || null,
      };
    }).sort((a, b) =>
      a.grade.localeCompare(b.grade) || a.section.localeCompare(b.section) || a.studentName.localeCompare(b.studentName));

    const classMap = new Map<string, { grade: string; section: string; granted: number; declined: number; pending: number; total: number }>();
    for (const row of students2) {
      const key = `${row.grade}||${row.section}`;
      if (!classMap.has(key)) classMap.set(key, { grade: row.grade, section: row.section, granted: 0, declined: 0, pending: 0, total: 0 });
      const c = classMap.get(key)!;
      c.total += 1;
      (c as any)[row.decision] += 1;
    }

    return {
      request: {
        _id: request._id, title: request.title, description: request.description, category: request.category,
        dueDate: request.dueDate, attachments: request.attachments || [], createdAt: request.createdAt, isActive: request.isActive,
      },
      students: students2,
      classSummary: Array.from(classMap.values()),
    };
  }

  async closeConsentRequest(schoolSlug: string, id: string) {
    const r = await this.consentRequestModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: { isActive: false } }, { new: true });
    if (!r) throw new NotFoundException('Consent request not found');
    return r;
  }

  async respondToConsent(
    consentRequestId: string, studentId: string, requestingUser: ScopedUser, respondingUserId: string,
    schoolSlug: string, decision: 'granted' | 'declined', respondedByName: string, notes?: string,
  ) {
    assertStudentAccess(requestingUser, studentId);
    const request = await this.consentRequestModel.findOne({ _id: consentRequestId, schoolSlug });
    if (!request) throw new NotFoundException('Consent request not found');
    if (!(request.studentIds || []).some((id: any) => String(id) === String(studentId))) throw new NotFoundException('Consent request not found');

    return this.consentResponseModel.findOneAndUpdate(
      { consentRequestId, studentId, schoolSlug },
      { $set: { decision, notes, respondedByName, respondedByUserId: respondingUserId } },
      { new: true, upsert: true },
    );
  }

  // ── My Leaves (student absence requests) ─────────────────────
  async createStudentLeave(studentId: string, requestingUser: ScopedUser, requestedByUserId: string, requestedByName: string, schoolSlug: string, data: any) {
    assertStudentAccess(requestingUser, studentId);
    const student = await this.studentModel.findOne({ _id: studentId, schoolSlug }).lean();
    if (!student) throw new NotFoundException('Student not found');

    const leave = await this.studentLeaveModel.create({
      studentId, studentName: `${(student as any).firstName || ''} ${(student as any).lastName || ''}`.trim(),
      fromDate: new Date(data.fromDate), toDate: new Date(data.toDate),
      reason: data.reason, leaveType: data.leaveType || 'other',
      requestedByUserId, requestedByName, status: 'pending',
      schoolSlug,
      campusId: (student as any).campusId ? (() => { try { return new Types.ObjectId((student as any).campusId); } catch { return null; } })() : null,
    });

    // Tell the child's class teacher (the same person who reviews it in the staff app) - of THIS school only; with no class teacher the
    // school's own admins hear about it instead. Never another school.
    try {
      await this.notifyLeaveRecipients(student, leave, schoolSlug, data, requestingUser);
    } catch { /* never fail the request over a notification */ }
    return leave;
  }

  /**
   * Who is told about a new student leave (R1). The class-teacher lookup is scoped to the student's own school (tenant) and, when both
   * sides carry a campus, to the student's campus; only an ACTIVE staff member of that school can be chosen. If the class has no class
   * teacher there, the school's principal / vice principal / admin / owner users are notified instead. If the school cannot be
   * determined nobody is notified (never guess across schools).
   */
  async notifyLeaveRecipients(student: any, leave: any, schoolSlug: string, data: any, requestingUser?: ScopedUser) {
    const tenantId = student?.tenantId ?? (requestingUser as any)?.tenantId;
    if (!tenantId || !Types.ObjectId.isValid(String(tenantId))) return;
    const profiles: any[] = await this.reportCardModel.db.collection('teacherProfiles')
      .find({ isClassTeacher: true, tenantId: idForms(tenantId) }).toArray();
    const studentCampus = student?.campusId ? String(student.campusId) : '';
    // A teacher can legitimately be class teacher of more than one section (common in Early Years) - classTeacherAssignments holds
    // all of them; falls back to the legacy singular fields for a profile that predates that array.
    const candidates = profiles.filter((p) => {
      if (studentCampus && p.campusId && String(p.campusId) !== studentCampus) return false;
      const assignments = p.classTeacherAssignments?.length
        ? p.classTeacherAssignments
        : (p.classTeacherOfGradeName ? [{ gradeName: p.classTeacherOfGradeName, sectionName: p.classTeacherOfSectionName }] : []);
      return assignments.some((a: any) => sameGrade(a.gradeName, student.currentGrade)
        && (!a.sectionName || sameSection(a.sectionName, student.currentSection)));
    });
    const when = `${new Date(data.fromDate).toDateString()} - ${new Date(data.toDate).toDateString()}`;
    for (const p of candidates) {
      const staff: any = await this.staffModel.findOne({ _id: p.staffId, tenantId: idForms(tenantId), isActive: { $ne: false } }).select('userId').lean();
      if (!staff?.userId) continue;
      await this.notificationModel.create({
        recipientUserId: staff.userId, type: 'leave_status', title: 'New leave request',
        body: `${leave.studentName}: ${when}. ${data.reason || ''}`.trim(),
        relatedEntityId: String(leave._id), schoolSlug,
      });
      return;
    }
    // no class teacher in this school for this class: this school's leadership only
    const admins: any[] = await this.userModel.find({
      tenantId: idForms(tenantId), isActive: { $ne: false },
      primaryRole: { $in: [UserRole.PRINCIPAL, UserRole.VICE_PRINCIPAL, UserRole.ADMIN, UserRole.INSTITUTION_OWNER] },
    }).select('_id').limit(20).lean();
    for (const u of admins) {
      await this.notificationModel.create({
        recipientUserId: u._id, type: 'leave_status', title: 'New leave request (no class teacher assigned)',
        body: `${leave.studentName} (${student.currentGrade || ''} ${student.currentSection || ''}): ${when}. ${data.reason || ''}`.trim(),
        relatedEntityId: String(leave._id), schoolSlug,
      });
    }
  }

  async getStudentLeaves(studentId: string, requestingUser: ScopedUser, schoolSlug: string) {
    assertStudentAccess(requestingUser, studentId);
    return this.studentLeaveModel.find({ studentId, schoolSlug }).sort({ createdAt: -1 }).lean();
  }

  // School-wide pending count for the Institution Overview dashboard's
  // Academics widget - everything else touching StudentLeave is scoped to
  // one student's own leave history.
  async getPendingStudentLeaveCount(schoolSlug: string) {
    const pending = await this.studentLeaveModel.countDocuments({ schoolSlug, status: 'pending' });
    return { pending };
  }

  // ── Notifications / Inbox (same data, two views) ──────────────
  async getNotifications(userId: string, schoolSlug: string, query: any) {
    const filter: any = { recipientUserId: new Types.ObjectId(userId), schoolSlug };
    if (query.unreadOnly === 'true') filter.isRead = false;
    return this.notificationModel.find(filter).sort({ createdAt: -1 }).limit(100).lean();
  }

  async markNotificationRead(id: string, userId: string, schoolSlug: string) {
    const n = await this.notificationModel.findOneAndUpdate(
      { _id: id, recipientUserId: new Types.ObjectId(userId), schoolSlug },
      { $set: { isRead: true, readAt: new Date() } }, { new: true },
    );
    if (!n) throw new NotFoundException('Notification not found');
    return n;
  }

  async markAllNotificationsRead(userId: string, schoolSlug: string) {
    const result = await this.notificationModel.updateMany(
      { recipientUserId: new Types.ObjectId(userId), schoolSlug, isRead: false },
      { $set: { isRead: true, readAt: new Date() } },
    );
    return { updated: result.modifiedCount };
  }

  // ── Messages ────────────────────────────────────────────────
  async getMyThreads(userId: string, schoolSlug: string) {
    return this.threadModel.find({ guardianUserId: new Types.ObjectId(userId), schoolSlug }).sort({ lastMessageAt: -1 }).lean();
  }

  /**
   * Parent starts a conversation with one of their child's teachers. The teacher must be in getTeachersForStudent (403 otherwise);
   * staff and student names come from the DB, never from the client.
   */
  async createThread(
    userId: string, guardianName: string, schoolSlug: string, requestingUser: ScopedUser,
    data: { studentId: string; staffId: string; subject: string; firstMessage: string }, tenantId?: string,
  ) {
    assertStudentAccess(requestingUser, data.studentId);
    const tid = tenantId || (requestingUser as any)?.tenantId;
    const teachers = await this.getTeachersForStudent(data.studentId, tid, schoolSlug);
    const teacher = teachers.find((t) => t.teacherId === String(data.staffId));
    if (!teacher) throw new ForbiddenException("You can only message your child's teachers.");
    const student: any = await this.studentModel.findOne({ _id: data.studentId, schoolSlug }).select('firstName lastName').lean();
    const studentName = `${student?.firstName || ''} ${student?.lastName || ''}`.trim();
    const thread = await this.threadModel.create({
      subject: data.subject, studentId: data.studentId, studentName,
      guardianUserId: userId, guardianName,
      staffId: data.staffId, staffName: teacher.teacherName,
      lastMessagePreview: data.firstMessage.slice(0, 140), lastMessageAt: new Date(), staffHasUnread: true,
      schoolSlug,
    });
    await this.messageModel.create({ threadId: thread._id, senderRole: 'guardian', senderName: guardianName, body: data.firstMessage, schoolSlug });
    await this.notifyStaffOfMessage(String(data.staffId), thread, guardianName, data.firstMessage, schoolSlug);
    return thread;
  }

  async getThreadMessages(threadId: string, userId: string, schoolSlug: string) {
    const thread = await this.threadModel.findOne({ _id: threadId, guardianUserId: new Types.ObjectId(userId), schoolSlug });
    if (!thread) throw new NotFoundException('Thread not found');
    if (thread.guardianHasUnread) {
      thread.guardianHasUnread = false;
      await thread.save();
    }
    return this.messageModel.find({ threadId, schoolSlug }).sort({ createdAt: 1 }).lean();
  }

  async sendMessage(threadId: string, userId: string, guardianName: string, schoolSlug: string, body: string) {
    const thread = await this.threadModel.findOne({ _id: threadId, guardianUserId: new Types.ObjectId(userId), schoolSlug });
    if (!thread) throw new NotFoundException('Thread not found');
    if (thread.status === 'closed') throw new BadRequestException('This conversation is closed.');
    const message = await this.messageModel.create({ threadId, senderRole: 'guardian', senderName: guardianName, body, schoolSlug });
    thread.lastMessagePreview = body.slice(0, 140);
    thread.lastMessageAt = new Date();
    thread.staffHasUnread = true;
    await thread.save();
    await this.notifyStaffOfMessage(String(thread.staffId), thread, guardianName, body, schoolSlug);
    return message;
  }

  private async notifyStaffOfMessage(staffId: string, thread: any, guardianName: string, body: string, schoolSlug: string) {
    try {
      const staff: any = await this.staffModel.findById(staffId).select('userId').lean();
      if (!staff?.userId) return;
      await this.notificationModel.create({
        recipientUserId: staff.userId, type: 'message', title: `New message from ${guardianName}`,
        body: body.slice(0, 140), relatedEntityId: String(thread._id), schoolSlug,
      });
    } catch { /* best effort */ }
  }
}

/** A student's own login (student portal), as opposed to a parent's. */
export function isStudentUser(user: any): boolean {
  return (user?.role || user?.primaryRole) === 'student';
}

/** Circulars are addressed by role: students read the ones sent to students, parents the ones sent to parents. */
function audienceRole(user: any): 'student' | 'parent' {
  return isStudentUser(user) ? 'student' : 'parent';
}

/**
 * Parent/student-facing shape of one syllabus. Counts follow the same rule
 * as SyllabusService.computeRollup (a topic with sub-topics counts each
 * sub-topic; otherwise the topic itself), recomputed here from the topics
 * so the numbers always agree with the ticks shown under them.
 */
export function syllabusCoverageView(s: any) {
  let total = 0;
  let covered = 0;
  let lastCoveredAt: Date | null = null;
  const seen = (d: any) => {
    if (!d) return;
    const t = new Date(d);
    if (!isNaN(t.getTime()) && (!lastCoveredAt || t > lastCoveredAt)) lastCoveredAt = t;
  };
  const units = (s.units || []).map((u: any) => {
    let uTotal = 0;
    let uCovered = 0;
    const topics = (u.topics || []).map((t: any) => {
      const subTopics = (t.subTopics || []).map((st: any) => ({
        subTopicNo: st.subTopicNo, subTopicName: st.subTopicName,
        isCovered: !!st.isCovered, coveredDate: st.isCovered ? st.coveredDate || null : null,
      }));
      if (subTopics.length) {
        uTotal += subTopics.length;
        uCovered += subTopics.filter((x: any) => x.isCovered).length;
        subTopics.forEach((x: any) => x.isCovered && seen(x.coveredDate));
      } else {
        uTotal += 1;
        if (t.isCovered) uCovered += 1;
      }
      if (t.isCovered) seen(t.coveredDate);
      return {
        topicNo: t.topicNo, topicName: t.topicName,
        pageFrom: t.pageFrom ?? null, pageTo: t.pageTo ?? null,
        isCovered: !!t.isCovered, coveredDate: t.isCovered ? t.coveredDate || null : null,
        subTopics,
      };
    });
    total += uTotal;
    covered += uCovered;
    return { unitNo: u.unitNo, unitName: u.unitName, totalTopics: uTotal, coveredTopics: uCovered, topics };
  });
  const coveragePct = total > 0 ? Math.round((covered / total) * 100) : 0;
  // 'behind' is a time-aware judgement the school's tracking sets; keep it.
  // Otherwise derive from the counts so a stale stored status can't
  // contradict the percentage beside it.
  const trackStatus = s.trackStatus === 'behind' && coveragePct < 100
    ? 'behind'
    : coveragePct === 100 ? 'completed' : coveragePct > 0 ? 'on_track' : 'not_started';
  return {
    syllabusId: s._id, subjectName: s.subjectName, teacherName: s.teacherName || null,
    academicYearLabel: s.academicYearLabel || null, term: s.term || null,
    gradeLevel: s.gradeLevel, sectionName: s.sectionName || null, publishedAt: s.publishedAt || null,
    totalTopics: total, coveredTopics: covered, coveragePct, trackStatus,
    lastCoveredAt, units,
  };
}
