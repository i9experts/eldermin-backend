import { Injectable, NotFoundException, BadRequestException, BadGatewayException, ForbiddenException } from '@nestjs/common';
import { TEACHING_ADMIN_ROLES } from '../auth/role-sets';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model, Types } from 'mongoose';
import { notifyGuardiansOfStudents, schoolSlugForTenant } from '../common/utils/notify-guardians.util';
import { gradeMatcher, sectionMatcher } from '../common/utils/class-match.util';
import * as XLSX from 'xlsx';
import { Syllabus, SyllabusDocument } from './schemas/syllabus.schema';
import { SloTemplate, SloTemplateDocument } from './schemas/slo-template.schema';
import { CourseEnrollment, CourseEnrollmentDocument } from './schemas/course-enrollment.schema';
import { Student, StudentDocument } from '../students/schemas/student.schema';
import { AcademicYear, AcademicYearDocument } from '../organization/schemas/organization.schema';
import { Assignment, AssignmentDocument } from '../modules/teaching/schemas/assignment.schema';
import { Staff, StaffDocument } from '../modules/hr/schemas/staff.schema';
import { TeacherProfile, TeacherProfileDocument } from '../modules/teaching/schemas/teacher-profile.schema';
import {
  CreateSyllabusDto, UpdateSyllabusDto, MarkTopicDto, MarkSubTopicDto, CreateSloTemplateDto, SyllabusQueryDto,
  CreateLessonDto, UpdateLessonDto, DeleteLessonDto,
} from './dto/syllabus.dto';
import { resolveCampusScope, ScopedUser } from '../auth/scope.util';
import {
  isTeacherCaller, teacherIdsMatch, resolveTeacherIdentity, normaliseTeacherIdForWrite, assertOwnsTeacherDoc, TeacherIdentity,
} from '../staff-portal/teacher-identity.util';

@Injectable()
export class SyllabusService {
  constructor(
    @InjectModel(Syllabus.name) private syllabusModel: Model<SyllabusDocument>,
    @InjectModel(SloTemplate.name) private sloTemplateModel: Model<SloTemplateDocument>,
    @InjectModel(AcademicYear.name) private academicYearModel: Model<AcademicYearDocument>,
    @InjectModel(Assignment.name) private assignmentModel: Model<AssignmentDocument>,
    @InjectModel(Staff.name) private staffModel: Model<StaffDocument>,
    @InjectModel(TeacherProfile.name) private teacherProfileModel: Model<TeacherProfileDocument>,
    @InjectModel(CourseEnrollment.name) private enrollmentModel: Model<CourseEnrollmentDocument>,
    @InjectModel(Student.name) private studentModel: Model<StudentDocument>,
    private configService: ConfigService,
  ) {}

  /** TEACHER callers only: who am I, from the DB (Staff.userId), never from the JWT claims. 403 when no Staff record. */
  private teacherIdentity(user: ScopedUser): Promise<TeacherIdentity> {
    return resolveTeacherIdentity(this.staffModel, this.teacherProfileModel, user as any);
  }

  /**
   * D12 (same pattern as lesson plans): approval belongs to PATCH :id/approve (admin set). Create and the raw-$set PUT
   * must not let a non-admin caller (a teacher, or a custom-role user whose base role is not an admin role) set
   * status 'approved' or write the approver-owned fields. Other statuses (draft/active/archived) stay writable.
   */
  private sanitizeApprovalFields(data: any, requestingUser?: ScopedUser): void {
    if (!requestingUser) return;
    const role = (requestingUser as any).role || (requestingUser as any).primaryRole;
    if (TEACHING_ADMIN_ROLES.includes(role)) return;
    if (data.status === 'approved') {
      throw new ForbiddenException('Only an administrator can approve a syllabus.');
    }
    delete data.approvedBy; delete data.approvedAt;
  }

  /** For a TEACHER caller, 403s unless the given syllabus is their own; a no-op for every other role. */
  private async assertSyllabusOwnership(syllabus: { teacherId?: any }, requestingUser?: ScopedUser): Promise<void> {
    if (!isTeacherCaller(requestingUser)) return;
    const me = await this.teacherIdentity(requestingUser!);
    assertOwnsTeacherDoc(me, syllabus.teacherId, 'You can only modify your own syllabus');
  }

  /**
   * Saves an existing syllabus after a small, targeted change (mark a
   * topic/sub-topic covered, add/edit/delete a lesson, generate a
   * pacing guide...). `validateModifiedOnly` matters here: a plain
   * `.save()` re-validates the ENTIRE document, including every other
   * unit/topic/lesson the caller never touched - so one legacy/imported
   * record elsewhere in the same syllabus (e.g. a lesson saved before
   * `type` became required) silently turned every unrelated checkbox
   * click on that whole syllabus into an unexplained "Internal server
   * error", with the real Mongoose ValidationError only visible in
   * Sentry, never to the admin who hit it. Only what actually changed
   * needs to be valid; the rest keeps whatever state it already had.
   * Anything that still fails after that (e.g. the field that actually
   * WAS just edited is invalid) is reported back as a real, readable
   * message instead of the generic 500.
   */
  private async saveSyllabus(syllabus: SyllabusDocument): Promise<void> {
    try {
      await syllabus.save({ validateModifiedOnly: true });
    } catch (err: any) {
      if (err?.name === 'ValidationError' || err?.name === 'CastError') {
        throw new BadRequestException(`Could not save: ${err.message}`);
      }
      throw err;
    }
  }

  // LMS Phase 3 - keeps a lesson's auto-spawned Assignment row in sync
  // with its own dueDate. Upserted on autoSpawnKey so editing the same
  // lesson's due date repeatedly updates one row instead of piling up
  // duplicates; clearing dueDate removes the spawned row entirely (a
  // lesson that's no longer "due" shouldn't keep showing in Homework).
  private async syncLessonAssignment(syllabus: SyllabusDocument, unitNo: number, topicNo: number, lesson: any, addedBy?: string) {
    const autoSpawnKey = `lesson:${syllabus._id}:${unitNo}:${topicNo}:${lesson.lessonNo}`;
    if (!lesson.dueDate) {
      await this.assignmentModel.deleteOne({ tenantId: syllabus.tenantId, autoSpawnKey });
      return;
    }
    await this.assignmentModel.findOneAndUpdate(
      { tenantId: syllabus.tenantId, autoSpawnKey },
      {
        $set: {
          institutionId: syllabus.institutionId, campusId: syllabus.campusId,
          teacherName: syllabus.teacherName, title: `${syllabus.subjectName}: ${lesson.title}`,
          description: lesson.description, subject: syllabus.subjectName, gradeLevel: syllabus.gradeLevel,
          sectionName: syllabus.sectionName, type: 'other', dueDate: lesson.dueDate, status: 'assigned', autoSpawnKey,
        },
        $setOnInsert: { tenantId: syllabus.tenantId },
      },
      { upsert: true, new: true },
    );
  }

  // Recomputes the cached rollup fields from the actual topic-level state -
  // called after every create/update/mark-topic so dashboard/report reads
  // never need to walk every topic themselves.
  private computeRollup(units: any[]): { totalTopics: number; coveredTopics: number; coveragePct: number; trackStatus: string } {
    const allTopics = units.flatMap((u) => u.topics || []);
    // Count at sub-topic granularity for any topic that has real
    // sub-topic detail, falling back to the topic itself otherwise -
    // this is what keeps older syllabi (created before sub-topics
    // existed) working unchanged, while newer, more granular ones get a
    // truer coverage percentage than "1 topic = 1 unit of progress"
    // would give once it's actually broken into several weeks of work.
    let totalTopics = 0;
    let coveredTopics = 0;
    for (const t of allTopics) {
      if (t.subTopics && t.subTopics.length > 0) {
        totalTopics += t.subTopics.length;
        coveredTopics += t.subTopics.filter((s: any) => s.isCovered).length;
      } else {
        totalTopics += 1;
        if (t.isCovered) coveredTopics += 1;
      }
    }
    const coveragePct = totalTopics > 0 ? Math.round((coveredTopics / totalTopics) * 100) : 0;
    let trackStatus = 'not_started';
    if (coveragePct === 100) trackStatus = 'completed';
    else if (coveragePct > 0) trackStatus = 'on_track'; // "behind" is a time-aware judgement set separately, see markTopic
    return { totalTopics, coveredTopics, coveragePct, trackStatus };
  }

  async create(tenantId: string, institutionId: string, createdBy: string, createdByName: string, dto: CreateSyllabusDto, requestingUser?: ScopedUser) {
    this.sanitizeApprovalFields(dto as any, requestingUser);
    const rollup = this.computeRollup(dto.units || []);
    const payload: any = {
      ...dto,
      tenantId,
      institutionId,
      createdBy,
      createdByName,
      campusId: requestingUser?.campusId ? new Types.ObjectId(requestingUser.campusId) : ((dto as any).campusId ? new Types.ObjectId((dto as any).campusId) : null),
      ...rollup,
    };
    // A teacher can only author a syllabus for themselves - derived
    // server-side, never trusted from the body. createdBy (who authored
    // the record, e.g. a coordinator creating on a teacher's behalf) is
    // untouched - teacherId is "whose class/subject this is", a separate
    // concept.
    if (isTeacherCaller(requestingUser)) {
      const me = await this.teacherIdentity(requestingUser!);
      payload.teacherId = normaliseTeacherIdForWrite(me, (dto as any).teacherId, 'You can only create a syllabus for yourself');
    }
    // "Section (optional)" left blank arrives as "" - store it as no
    // section (= the whole grade), the same as every reader expects.
    if (isBlankSection(payload.sectionName)) delete payload.sectionName;
    const syllabus = new this.syllabusModel(payload);
    return syllabus.save();
  }

  async findAll(tenantId: string, query: SyllabusQueryDto, requestingUser?: ScopedUser) {
    const filter: any = { tenantId };
    if (query.gradeLevel) filter.gradeLevel = query.gradeLevel;
    if (query.sectionName) filter.sectionName = query.sectionName;
    if (query.subjectName) filter.subjectName = query.subjectName;
    if (query.academicYearLabel) filter.academicYearLabel = query.academicYearLabel;
    if (query.term) filter.term = query.term;
    if (query.teacherId) filter.teacherId = new Types.ObjectId(query.teacherId);
    if (query.status) filter.status = query.status;
    if (query.trackStatus) filter.trackStatus = query.trackStatus;
    if (requestingUser) {
      const effectiveCampusId = resolveCampusScope(requestingUser, undefined);
      if (effectiveCampusId) filter.campusId = effectiveCampusId;
    }
    // A teacher only ever sees their own syllabi - query.teacherId is
    // caller-suppliable and must never be trusted to narrow (or, left
    // absent as every current screen does, to widen) this to someone
    // else's. Scoped by teacherId (whose class/subject it is), not
    // createdBy (provenance/audit - a coordinator may have authored it on
    // the teacher's behalf, which shouldn't hide it from that teacher).
    if (isTeacherCaller(requestingUser)) {
      const me = await this.teacherIdentity(requestingUser!);
      filter.teacherId = teacherIdsMatch(me);
    }
    return this.syllabusModel.find(filter).sort({ gradeLevel: 1, subjectName: 1 }).lean();
  }

  async findOne(tenantId: string, id: string, requestingUser?: ScopedUser) {
    const syllabus: any = await this.syllabusModel.findOne({ _id: id, tenantId }).lean();
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    if (isTeacherCaller(requestingUser)) {
      const me = await this.teacherIdentity(requestingUser!);
      assertOwnsTeacherDoc(me, syllabus.teacherId, 'You can only view your own syllabus');
    }
    return syllabus;
  }

  async update(tenantId: string, id: string, dto: UpdateSyllabusDto, requestingUser?: ScopedUser) {
    const existing = await this.syllabusModel.findOne({ _id: id, tenantId });
    if (!existing) throw new NotFoundException('Syllabus not found');
    if (isTeacherCaller(requestingUser)) {
      const me = await this.teacherIdentity(requestingUser!);
      assertOwnsTeacherDoc(me, (existing as any).teacherId, 'You can only modify your own syllabus');
      if ('teacherId' in (dto as any)) {
        (dto as any).teacherId = normaliseTeacherIdForWrite(me, (dto as any).teacherId, 'You can only create a syllabus for yourself');
      }
    }

    this.sanitizeApprovalFields(dto as any, requestingUser);
    const update: any = { ...dto };
    if (dto.units) {
      // Preserve existing tracking state per topic when the design is
      // edited - matching by unitNo+topicNo - so editing a syllabus's
      // description/objectives doesn't silently wipe a teacher's already-
      // recorded coverage progress.
      const existingTopicMap = new Map<string, any>();
      for (const u of existing.units || []) {
        for (const t of (u as any).topics || []) {
          existingTopicMap.set(`${(u as any).unitNo}-${t.topicNo}`, t);
        }
      }
      update.units = dto.units.map((u) => ({
        ...u,
        topics: (u.topics || []).map((t) => {
          const prior = existingTopicMap.get(`${u.unitNo}-${t.topicNo}`);
          return prior
            ? { ...t, isCovered: prior.isCovered, coveredDate: prior.coveredDate, coveredBy: prior.coveredBy, actualLessonsUsed: prior.actualLessonsUsed, notes: prior.notes, lessons: prior.lessons }
            : t;
        }),
      }));
      Object.assign(update, this.computeRollup(update.units));
    }

    const unset: Record<string, ''> = {};
    if ('sectionName' in update && isBlankSection(update.sectionName)) {
      delete update.sectionName;
      unset.sectionName = '';
    }
    const updated = await this.syllabusModel.findOneAndUpdate(
      { _id: id, tenantId },
      Object.keys(unset).length ? { $set: update, $unset: unset } : { $set: update },
      { new: true },
    );
    return updated;
  }

  async remove(tenantId: string, id: string) {
    const result = await this.syllabusModel.findOneAndDelete({ _id: id, tenantId });
    if (!result) throw new NotFoundException('Syllabus not found');
    return { message: 'Syllabus deleted' };
  }

  // ── LMS: lessons (content attached to a topic) ─────────────────
  private findTopic(syllabus: any, unitNo: number, topicNo: number): any {
    const unit = (syllabus.units as any[]).find((u) => u.unitNo === unitNo);
    if (!unit) throw new NotFoundException(`Unit ${unitNo} not found`);
    const topic = (unit.topics as any[]).find((t: any) => t.topicNo === topicNo);
    if (!topic) throw new NotFoundException(`Topic ${topicNo} not found in unit ${unitNo}`);
    return topic;
  }

  async addLesson(tenantId: string, id: string, dto: CreateLessonDto, addedBy: string, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId });
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus, requestingUser);
    const topic = this.findTopic(syllabus, dto.unitNo, dto.topicNo);
    if (!dto.url?.trim() && !dto.fileUrl?.trim()) {
      throw new BadRequestException('A lesson needs a link (video, document, or reading).');
    }
    const nextLessonNo = (topic.lessons || []).reduce((max: number, l: any) => Math.max(max, l.lessonNo), 0) + 1;
    topic.lessons = topic.lessons || [];
    const lesson = {
      lessonNo: nextLessonNo, title: dto.title, description: dto.description,
      type: dto.type, url: dto.url, fileUrl: dto.fileUrl, fileName: dto.fileName,
      order: dto.order ?? topic.lessons.length, addedBy, addedAt: new Date(),
      dueDate: dto.dueDate ? new Date(dto.dueDate) : undefined,
      releaseDate: dto.releaseDate ? new Date(dto.releaseDate) : undefined,
    };
    topic.lessons.push(lesson);
    syllabus.markModified('units');
    await this.saveSyllabus(syllabus);
    if (lesson.dueDate) await this.syncLessonAssignment(syllabus, dto.unitNo, dto.topicNo, lesson, addedBy);
    return syllabus;
  }

  async updateLesson(tenantId: string, id: string, dto: UpdateLessonDto, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId });
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus, requestingUser);
    const topic = this.findTopic(syllabus, dto.unitNo, dto.topicNo);
    const lesson = (topic.lessons as any[]).find((l: any) => l.lessonNo === dto.lessonNo);
    if (!lesson) throw new NotFoundException(`Lesson ${dto.lessonNo} not found in topic ${dto.topicNo}`);
    if (dto.title != null) lesson.title = dto.title;
    if (dto.description != null) lesson.description = dto.description;
    if (dto.type != null) lesson.type = dto.type;
    if (dto.url != null) lesson.url = dto.url;
    if (dto.fileUrl != null) lesson.fileUrl = dto.fileUrl;
    if (dto.fileName != null) lesson.fileName = dto.fileName;
    if (dto.order != null) lesson.order = dto.order;
    if (dto.dueDate !== undefined) lesson.dueDate = dto.dueDate ? new Date(dto.dueDate) : undefined;
    if (dto.releaseDate !== undefined) lesson.releaseDate = dto.releaseDate ? new Date(dto.releaseDate) : undefined;
    syllabus.markModified('units');
    await this.saveSyllabus(syllabus);
    await this.syncLessonAssignment(syllabus, dto.unitNo, dto.topicNo, lesson);
    return syllabus;
  }

  async deleteLesson(tenantId: string, id: string, dto: DeleteLessonDto, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId });
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus, requestingUser);
    const topic = this.findTopic(syllabus, dto.unitNo, dto.topicNo);
    const before = (topic.lessons || []).length;
    topic.lessons = (topic.lessons as any[]).filter((l: any) => l.lessonNo !== dto.lessonNo);
    if (topic.lessons.length === before) throw new NotFoundException(`Lesson ${dto.lessonNo} not found in topic ${dto.topicNo}`);
    syllabus.markModified('units');
    await this.saveSyllabus(syllabus);
    await this.assignmentModel.deleteOne({
      tenantId: syllabus.tenantId, autoSpawnKey: `lesson:${syllabus._id}:${dto.unitNo}:${dto.topicNo}:${dto.lessonNo}`,
    });
    return syllabus;
  }

  // Deliberately separate from `status` (the teacher/coordinator planning
  // workflow) - toggled only when the school is ready for this syllabus's
  // lesson content to actually appear in Parent Portal.
  async setPublished(tenantId: string, id: string, published: boolean, publishedBy: string, requestingUser?: ScopedUser) {
    if (isTeacherCaller(requestingUser)) {
      const existing = await this.syllabusModel.findOne({ _id: id, tenantId }).select('teacherId').lean();
      if (!existing) throw new NotFoundException('Syllabus not found');
      await this.assertSyllabusOwnership(existing as any, requestingUser);
    }
    const syllabus = await this.syllabusModel.findOneAndUpdate(
      { _id: id, tenantId },
      { $set: { publishedToStudents: published, publishedAt: published ? new Date() : undefined, publishedBy: published ? publishedBy : undefined } },
      { new: false },
    );
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    const wasPublished = !!(syllabus as any).publishedToStudents;
    const alreadyNotified = !!(syllabus as any).parentsNotifiedAt;
    (syllabus as any).publishedToStudents = published;
    (syllabus as any).publishedAt = published ? new Date() : undefined;
    (syllabus as any).publishedBy = published ? publishedBy : undefined;
    // Tell the class's parents ONCE, the first time it ever goes out - not on a re-publish click and not after an
    // unpublish/republish. `parentsNotifiedAt` is claimed atomically (so two concurrent publishes cannot both notify) and is never
    // cleared. A syllabus that was published before this flag existed was already notified under the old rule, so unpublishing it
    // records the flag too. Best-effort: nothing here ever fails the publish itself.
    try {
      if (published && !wasPublished && !alreadyNotified) {
        const claimed = await this.syllabusModel.findOneAndUpdate(
          { _id: id, tenantId, parentsNotifiedAt: { $exists: false } },
          { $set: { parentsNotifiedAt: new Date() } },
          { new: true },
        );
        if (claimed) {
          (syllabus as any).parentsNotifiedAt = (claimed as any).parentsNotifiedAt;
          await this.notifyParentsSyllabusPublished(syllabus as any);
        }
      } else if (!published && wasPublished && !alreadyNotified) {
        await this.syllabusModel.updateOne({ _id: id, tenantId, parentsNotifiedAt: { $exists: false } }, { $set: { parentsNotifiedAt: new Date() } });
      }
    } catch {
      /* the publish already succeeded */
    }
    return syllabus;
  }

  /** In-app notification to the parents of every active student who can now see this syllabus. */
  private async notifyParentsSyllabusPublished(s: any): Promise<number> {
    try {
      const db = this.syllabusModel.db;
      const schoolSlug = await schoolSlugForTenant(db, s.tenantId);
      if (!schoolSlug) return 0;
      let studentIds: any[];
      if (s.enrollmentMode === 'manual') {
        studentIds = await this.enrollmentModel.find({ tenantId: s.tenantId, syllabusId: s._id, status: 'active' }).distinct('studentId');
      } else {
        const filter: any = { schoolSlug, status: 'active', currentGrade: gradeMatcher(s.gradeLevel) };
        if (!isBlankSection(s.sectionName)) filter.currentSection = sectionMatcher(s.sectionName);
        if (s.campusId) filter.campusId = String(s.campusId);
        studentIds = (await this.studentModel.find(filter).select('_id').lean()).map((x: any) => x._id);
      }
      return await notifyGuardiansOfStudents(db, studentIds, {
        schoolSlug, type: 'syllabus', relatedEntityId: String(s._id),
        title: `${s.subjectName} syllabus is now available`,
        body: `See the topics for ${s.subjectName}${s.term ? ` (${s.term})` : ''} and track what has been covered in class.`,
      });
    } catch {
      return 0;
    }
  }

  // ── LMS Phase 1: explicit enrollment ────────────────────────────
  // Switching a syllabus to 'manual' doesn't touch any existing
  // CourseEnrollment rows or drop any student currently seeing it via
  // grade/section match - a teacher flips it, then uses enrollStudents
  // below to actually build the roster. Switching back to
  // 'auto_by_class' makes any CourseEnrollment rows irrelevant again
  // (not deleted - a later switch back to 'manual' would see the same
  // roster) since visibility reverts to grade/section match.
  async setEnrollmentMode(tenantId: string, id: string, enrollmentMode: string, requestingUser?: ScopedUser) {
    if (isTeacherCaller(requestingUser)) {
      const existing = await this.syllabusModel.findOne({ _id: id, tenantId }).select('teacherId').lean();
      if (!existing) throw new NotFoundException('Syllabus not found');
      await this.assertSyllabusOwnership(existing as any, requestingUser);
    }
    const syllabus = await this.syllabusModel.findOneAndUpdate(
      { _id: id, tenantId },
      { $set: { enrollmentMode } },
      { new: true },
    );
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    return syllabus;
  }

  async enrollStudents(tenantId: string, schoolSlug: string, id: string, studentIds: string[], enrolledBy: string, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId }).select('teacherId enrollmentMode').lean();
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus as any, requestingUser);
    if ((syllabus as any).enrollmentMode !== 'manual') {
      throw new BadRequestException('This course auto-enrolls by class - switch it to manual enrollment first.');
    }
    const students = await this.studentModel.find({ _id: { $in: studentIds }, schoolSlug }).select('firstName lastName').lean();
    if (students.length !== studentIds.length) {
      throw new BadRequestException('One or more students could not be found at this school.');
    }
    const tenantObjectId = new Types.ObjectId(tenantId);
    const ops = students.map((s: any) => ({
      updateOne: {
        filter: { syllabusId: new Types.ObjectId(id), studentId: s._id },
        update: {
          $set: {
            tenantId: tenantObjectId, schoolSlug, studentName: `${s.firstName || ''} ${s.lastName || ''}`.trim(),
            status: 'active', enrolledBy, enrolledAt: new Date(),
          },
          $unset: { droppedAt: '' },
        },
        upsert: true,
      },
    }));
    await this.enrollmentModel.bulkWrite(ops as any);
    return this.listEnrollments(tenantId, id, requestingUser);
  }

  async unenrollStudent(tenantId: string, id: string, studentId: string, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId }).select('teacherId').lean();
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus as any, requestingUser);
    const result = await this.enrollmentModel.findOneAndUpdate(
      { syllabusId: id, studentId, tenantId },
      { $set: { status: 'dropped', droppedAt: new Date() } },
      { new: true },
    );
    if (!result) throw new NotFoundException('Enrollment not found');
    return { message: 'Student unenrolled' };
  }

  async listEnrollments(tenantId: string, id: string, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId }).select('teacherId').lean();
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus as any, requestingUser);
    return this.enrollmentModel.find({ syllabusId: id, tenantId, status: 'active' }).sort({ studentName: 1 }).lean();
  }

  async approve(tenantId: string, id: string, approverName: string) {
    const syllabus = await this.syllabusModel.findOneAndUpdate(
      { _id: id, tenantId },
      { $set: { status: 'approved', approvedBy: approverName, approvedAt: new Date() } },
      { new: true },
    );
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    return syllabus;
  }

  // ── Tracking ────────────────────────────────────────────────
  // Computes which real calendar week (1-based, within the matched term)
  // a given date falls in - anchored to the school's own actual
  // AcademicYear/Term start date, not an invented parallel numbering.
  // Returns null if no matching academic year/term is found, so callers
  // can distinguish "week 1" from "we genuinely don't know."
  private async computeCurrentWeek(schoolSlug: string, academicYearLabel: string, term: string, asOf: Date = new Date()): Promise<number | null> {
    const year = await this.academicYearModel.findOne({ schoolSlug, name: academicYearLabel }).lean();
    if (!year) return null;
    const matchedTerm = (year.terms || []).find((t: any) => t.name === term);
    const termStart = matchedTerm?.startDate ? new Date(matchedTerm.startDate) : null;
    if (!termStart) return null;
    const diffMs = asOf.getTime() - termStart.getTime();
    if (diffMs < 0) return null; // term hasn't started yet
    return Math.floor(diffMs / (7 * 24 * 60 * 60 * 1000)) + 1;
  }

  async markSubTopic(tenantId: string, id: string, dto: MarkSubTopicDto, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId });
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus, requestingUser);

    const unit = (syllabus.units as any[]).find((u) => u.unitNo === dto.unitNo);
    if (!unit) throw new NotFoundException(`Unit ${dto.unitNo} not found`);
    const topic = (unit.topics as any[]).find((t: any) => t.topicNo === dto.topicNo);
    if (!topic) throw new NotFoundException(`Topic ${dto.topicNo} not found in unit ${dto.unitNo}`);
    const subTopic = (topic.subTopics as any[]).find((s: any) => s.subTopicNo === dto.subTopicNo);
    if (!subTopic) throw new NotFoundException(`Sub-topic ${dto.subTopicNo} not found in topic ${dto.topicNo}`);

    subTopic.isCovered = dto.isCovered;
    subTopic.coveredDate = dto.isCovered ? new Date() : undefined;
    subTopic.coveredBy = dto.coveredBy;
    if (dto.notes != null) subTopic.notes = dto.notes;

    // Derive the parent topic's coverage from its sub-topics, since a
    // topic with real sub-topic detail shouldn't be independently
    // markable while the sub-topics underneath disagree with it.
    if (topic.subTopics.length > 0) {
      const allCovered = (topic.subTopics as any[]).every((s: any) => s.isCovered);
      topic.isCovered = allCovered;
      topic.coveredDate = allCovered ? new Date() : undefined;
      topic.coveredBy = allCovered ? dto.coveredBy : undefined;
    }

    const rollup = this.computeRollup(syllabus.units as any[]);
    Object.assign(syllabus, rollup, { lastTrackedAt: new Date() });
    syllabus.markModified('units');
    await this.saveSyllabus(syllabus);
    return syllabus;
  }

  // Real "what am I teaching this week" view - finds every sub-topic
  // across every syllabus this teacher is assigned to, planned for the
  // real current week (computed per-syllabus, since different subjects
  // can be on different academic years/terms), grouped by subject/class
  // so a teacher sees their whole week in one place rather than
  // checking each class's syllabus separately.
  async getTeacherWeeklyPlanner(tenantId: string, schoolSlug: string, teacherId: string, requestingUser?: ScopedUser) {
    // A TEACHER caller always gets their OWN planner (both ids); the query param is ignored for them (it used to read any teacher's, and a
    // malformed id was a 500). Other roles keep the param.
    let teacherFilter: any;
    if (isTeacherCaller(requestingUser)) teacherFilter = teacherIdsMatch(await this.teacherIdentity(requestingUser!));
    else {
      // no teacher chosen (the web only sends one once a teacher is picked): nothing to plan, as before (an absent id used to match nobody)
      if (teacherId === undefined || teacherId === null || teacherId === '') return [];
      if (!Types.ObjectId.isValid(String(teacherId))) throw new BadRequestException('teacherId must be a valid id');
      teacherFilter = new Types.ObjectId(teacherId);
    }
    const syllabi = await this.syllabusModel.find({ tenantId, teacherId: teacherFilter, status: { $in: ['active', 'approved'] } }).lean();

    const results: any[] = [];
    for (const s of syllabi) {
      const currentWeek = await this.computeCurrentWeek(schoolSlug, s.academicYearLabel, s.term);
      if (currentWeek === null) continue;

      const thisWeekSubTopics: any[] = [];
      for (const unit of s.units || []) {
        for (const topic of (unit as any).topics || []) {
          for (const sub of (topic as any).subTopics || []) {
            if (sub.plannedWeek === currentWeek) {
              thisWeekSubTopics.push({
                unitNo: unit.unitNo, unitName: unit.unitName,
                topicNo: topic.topicNo, topicName: topic.topicName,
                subTopicNo: sub.subTopicNo, subTopicName: sub.subTopicName,
                isCovered: sub.isCovered,
              });
            }
          }
        }
      }
      if (thisWeekSubTopics.length > 0) {
        results.push({
          syllabusId: s._id, subjectName: s.subjectName, gradeLevel: s.gradeLevel, sectionName: s.sectionName,
          currentWeek, subTopics: thisWeekSubTopics,
        });
      }
    }
    return results;
  }

  // ── SLO Templates ──────────────────────────────────────────────────
  // Reusable, sourced curriculum content a coordinator applies to
  // *start* a new syllabus - never auto-applied silently, and never
  // presented as verified unless it genuinely carries a real source.
  async createSloTemplate(schoolSlug: string, dto: CreateSloTemplateDto) {
    const template = new this.sloTemplateModel({ ...dto, schoolSlug });
    return template.save();
  }

  async updateSloTemplate(schoolSlug: string, id: string, dto: Partial<CreateSloTemplateDto>) {
    const template = await this.sloTemplateModel.findOneAndUpdate(
      { _id: id, schoolSlug },
      { $set: dto },
      { new: true },
    );
    if (!template) throw new NotFoundException('SLO template not found');
    return template;
  }

  /** Generates a blank, structured fill-in workbook - a coordinator fills
   * this out from their real source document, then uploads it back via
   * parseSloTemplateUpload. This is purely a structured data-entry aid,
   * not an attempt to extract or infer curriculum content on its own. */
  generateSloTemplateDownload(): Buffer {
    const wb = XLSX.utils.book_new();
    const legend = [
      ['SLO Template Fill-In Sheet'],
      [''],
      ['Instructions: Fill in one row per Topic. Group topics under the same Unit Number to belong to the same Unit.'],
      ['Learning Objectives: separate multiple objectives with a semicolon ( ; ).'],
      ['Do not change the column headers in row 7. Delete the example row (row 8) before adding your own real content.'],
      [''],
      ['Unit Number', 'Unit Name', 'Topic Number', 'Topic Name', 'Learning Objectives'],
      [1, 'Numbers and Operations', 1, 'Adding Fractions', 'Add fractions with like denominators; Add fractions with unlike denominators'],
    ];
    const ws = XLSX.utils.aoa_to_sheet(legend);
    ws['!cols'] = [{ wch: 12 }, { wch: 28 }, { wch: 12 }, { wch: 28 }, { wch: 60 }];
    XLSX.utils.book_append_sheet(wb, ws, 'SLO Template');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  /** Parses an uploaded, filled-in fill-in sheet into the same
   * units/topics structure SLO templates already use. Returns a preview
   * only - never saves anything - so the coordinator reviews the parsed
   * result before it becomes a real template. */
  parseSloTemplateUpload(fileBuffer: Buffer): { unitNo: number; unitName: string; topics: { topicNo: number; topicName: string; learningObjectives: string[] }[] }[] {
    const wb = XLSX.read(fileBuffer, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows: any[][] = XLSX.utils.sheet_to_json(sheet, { header: 1 });

    // Header row is expected around row 7 (index 6) per the downloaded
    // template, but search for it directly rather than assuming an exact
    // row number, in case the coordinator added or removed instruction
    // rows above it.
    const headerRowIdx = rows.findIndex((r) => (r[0] + '').trim() === 'Unit Number');
    if (headerRowIdx === -1) {
      throw new BadRequestException('Could not find the expected header row ("Unit Number", "Unit Name", "Topic Number", "Topic Name", "Learning Objectives"). Please use the downloaded template without changing its column headers.');
    }

    const dataRows = rows.slice(headerRowIdx + 1).filter((r) => r[0] !== undefined && r[0] !== '' && r[1] !== undefined && r[1] !== '');
    if (dataRows.length === 0) {
      throw new BadRequestException('No data rows found below the header row.');
    }

    const unitsMap = new Map<number, { unitNo: number; unitName: string; topics: any[] }>();
    for (const row of dataRows) {
      const unitNo = Number(row[0]);
      const unitName = (row[1] || '').toString().trim();
      const topicNo = Number(row[2]);
      const topicName = (row[3] || '').toString().trim();
      const objectivesRaw = (row[4] || '').toString().trim();
      if (!unitName || !topicName || Number.isNaN(unitNo) || Number.isNaN(topicNo)) continue;

      if (!unitsMap.has(unitNo)) unitsMap.set(unitNo, { unitNo, unitName, topics: [] });
      unitsMap.get(unitNo)!.topics.push({
        topicNo,
        topicName,
        learningObjectives: objectivesRaw ? objectivesRaw.split(';').map((o) => o.trim()).filter(Boolean) : [],
      });
    }

    const units = Array.from(unitsMap.values()).sort((a, b) => a.unitNo - b.unitNo);
    if (units.length === 0) {
      throw new BadRequestException('No valid rows could be parsed - check that Unit Number and Topic Number columns contain numbers.');
    }
    return units;
  }

  async listSloTemplates(schoolSlug: string, subjectName?: string, gradeLevel?: string, framework?: string) {
    const filter: any = { schoolSlug };
    if (subjectName) filter.subjectName = subjectName;
    if (gradeLevel) filter.gradeLevel = gradeLevel;
    if (framework) filter.framework = framework;
    return this.sloTemplateModel.find(filter).sort({ subjectName: 1, gradeLevel: 1 }).lean();
  }

  async getSloTemplate(schoolSlug: string, id: string) {
    const template = await this.sloTemplateModel.findOne({ _id: id, schoolSlug }).lean();
    if (!template) throw new NotFoundException('SLO template not found');
    return template;
  }

  async deleteSloTemplate(schoolSlug: string, id: string) {
    const result = await this.sloTemplateModel.deleteOne({ _id: id, schoolSlug });
    if (result.deletedCount === 0) throw new NotFoundException('SLO template not found');
    return { deleted: true };
  }

  // Real, mathematical distribution of existing topics/sub-topics
  // across the term's actual available weeks - proportional to each
  // topic's estimatedLessons, so a topic planned to take 3x as long as
  // another gets roughly 3x the weeks. Never invents or alters any
  // curriculum content, purely assigns plannedWeek to what's already
  // there. Overwrites any existing plannedWeek values, since this is
  // meant as a single deliberate "generate my pacing guide" action, not
  // an incremental merge.
  async generatePacingGuide(tenantId: string, id: string) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId });
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    const totalWeeks = syllabus.totalWeeks || 0;
    if (totalWeeks < 1) throw new BadRequestException('Set Total Weeks on the syllabus before generating a pacing guide');

    const allTopics = (syllabus.units as any[]).flatMap((u) => u.topics || []);
    const totalEstimatedLessons = allTopics.reduce((sum, t) => sum + (t.estimatedLessons || 1), 0) || 1;

    let weekCursor = 1;
    for (const topic of allTopics) {
      const topicShareOfWeeks = Math.max(1, Math.round(((topic.estimatedLessons || 1) / totalEstimatedLessons) * totalWeeks));
      const subTopics = topic.subTopics || [];
      if (subTopics.length > 0) {
        // Spread this topic's sub-topics evenly across its own share of weeks
        subTopics.forEach((sub: any, idx: number) => {
          const weekOffset = Math.floor((idx / subTopics.length) * topicShareOfWeeks);
          sub.plannedWeek = Math.min(totalWeeks, weekCursor + weekOffset);
        });
      }
      weekCursor = Math.min(totalWeeks, weekCursor + topicShareOfWeeks);
    }

    syllabus.markModified('units');
    await this.saveSyllabus(syllabus);
    return syllabus;
  }

  // Reuses the exact same server-side Anthropic call pattern already
  // established in analytics.service.ts - never called from the client
  // directly. A recommendation, not a fact: unlike SLO content, a
  // sensible assessment weighting isn't something that can be "wrong"
  // against an official source in the same way, so this is fine to
  // generate directly rather than needing a verified template.
  async recommendAssessmentBreakdown(subjectName: string, gradeLevel: string, framework: string) {
    const apiKey = this.configService.get<string>('ANTHROPIC_API_KEY');
    if (!apiKey) throw new BadGatewayException('AI recommendation service is not configured.');

    const systemPrompt = `You are a curriculum assessment specialist. Given a subject, grade level, and curriculum framework, recommend a sensible assessment weighting breakdown.
Respond with ONLY raw JSON, no markdown, no preamble:
{ "midTermPct": number, "finalExamPct": number, "classworkPct": number, "homeworkPct": number, "reasoning": string (1-2 sentences explaining the weighting choice) }
The four percentages must sum to exactly 100. Base the reasoning on real, sensible assessment practice for this subject/grade/framework combination (e.g. younger grades typically weight continuous classwork more heavily than final exams; practical subjects may weight coursework more than theory subjects).`;

    let response: Response;
    try {
      response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: 'claude-sonnet-5',
          max_tokens: 400,
          system: systemPrompt,
          messages: [{ role: 'user', content: `Subject: ${subjectName}\nGrade Level: ${gradeLevel}\nFramework: ${framework}` }],
        }),
      });
    } catch {
      throw new BadGatewayException('Could not reach the AI recommendation service.');
    }
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new BadGatewayException(`AI recommendation request failed (${response.status}): ${errBody.slice(0, 200)}`);
    }

    const result = await response.json();
    const textBlock = (result?.content || []).find((b: any) => b.type === 'text');
    const text = textBlock?.text || '{}';
    const clean = text.replace(/```json|```/g, '').trim();
    try {
      return JSON.parse(clean);
    } catch {
      throw new BadGatewayException('AI recommendation returned an unparseable response.');
    }
  }

  async markTopic(tenantId: string, id: string, dto: MarkTopicDto, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId });
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus, requestingUser);

    const unit = (syllabus.units as any[]).find((u) => u.unitNo === dto.unitNo);
    if (!unit) throw new NotFoundException(`Unit ${dto.unitNo} not found`);
    const topic = (unit.topics as any[]).find((t: any) => t.topicNo === dto.topicNo);
    if (!topic) throw new NotFoundException(`Topic ${dto.topicNo} not found in unit ${dto.unitNo}`);
    if (Array.isArray(topic.subTopics) && topic.subTopics.length > 0) {
      throw new BadRequestException('This topic has sub-topics, so its coverage comes from them. Mark the sub-topics instead.');
    }

    topic.isCovered = dto.isCovered;
    topic.coveredDate = dto.isCovered ? new Date() : undefined;
    topic.coveredBy = dto.coveredBy;
    if (dto.actualLessonsUsed != null) topic.actualLessonsUsed = dto.actualLessonsUsed;
    if (dto.notes != null) topic.notes = dto.notes;

    const rollup = this.computeRollup(syllabus.units as any[]);
    Object.assign(syllabus, rollup, { lastTrackedAt: new Date() });
    syllabus.markModified('units');
    await this.saveSyllabus(syllabus);
    return syllabus;
  }

  // Explicit "mark behind schedule" - a time-aware judgement (are we
  // further into the term than our coverage% suggests we should be) that
  // a coordinator sets deliberately, rather than something the system can
  // infer purely from coverage% alone without knowing the term's real
  // calendar pace.
  async setBehindSchedule(tenantId: string, id: string, behind: boolean, requestingUser?: ScopedUser) {
    const syllabus = await this.syllabusModel.findOne({ _id: id, tenantId });
    if (!syllabus) throw new NotFoundException('Syllabus not found');
    await this.assertSyllabusOwnership(syllabus, requestingUser);
    if (behind) {
      syllabus.trackStatus = 'behind';
    } else {
      const rollup = this.computeRollup(syllabus.units as any[]);
      syllabus.trackStatus = rollup.trackStatus;
    }
    await this.saveSyllabus(syllabus);
    return syllabus;
  }

  // ── Dashboard ───────────────────────────────────────────────
  async getDashboard(tenantId: string, academicYearLabel?: string) {
    const filter: any = { tenantId };
    if (academicYearLabel) filter.academicYearLabel = academicYearLabel;

    const all = await this.syllabusModel.find(filter).lean();
    const totalSyllabi = all.length;
    const avgCoverage = totalSyllabi > 0
      ? Math.round(all.reduce((sum, s: any) => sum + (s.coveragePct || 0), 0) / totalSyllabi)
      : 0;
    const behindCount = all.filter((s: any) => s.trackStatus === 'behind').length;
    const completedCount = all.filter((s: any) => s.trackStatus === 'completed').length;
    const pendingApprovalCount = all.filter((s: any) => s.status === 'active').length;
    const draftCount = all.filter((s: any) => s.status === 'draft').length;

    const byGrade: Record<string, { count: number; avgCoverage: number }> = {};
    for (const s of all as any[]) {
      if (!byGrade[s.gradeLevel]) byGrade[s.gradeLevel] = { count: 0, avgCoverage: 0 };
      byGrade[s.gradeLevel].count += 1;
      byGrade[s.gradeLevel].avgCoverage += s.coveragePct || 0;
    }
    for (const g of Object.keys(byGrade)) {
      byGrade[g].avgCoverage = Math.round(byGrade[g].avgCoverage / byGrade[g].count);
    }

    // LMS Phase 3 - lightweight content-authoring stats, computed from
    // the same `all` fetch above (no extra query). Deliberately just
    // "how much LMS content exists and is live" - per-student completion
    // analytics live on the Student 360 Learning tab instead, where a
    // single student's own numbers actually mean something; averaging
    // them across a whole school here would hide more than it shows.
    let publishedCourseCount = 0;
    let totalLessonsAuthored = 0;
    for (const s of all as any[]) {
      if (s.publishedToStudents) publishedCourseCount += 1;
      for (const u of s.units || []) {
        for (const t of u.topics || []) {
          totalLessonsAuthored += (t.lessons || []).length;
        }
      }
    }

    return {
      totalSyllabi, avgCoverage, behindCount, completedCount, pendingApprovalCount, draftCount,
      publishedCourseCount, totalLessonsAuthored,
      byGrade,
      behindList: (all as any[]).filter((s) => s.trackStatus === 'behind').map((s) => ({
        _id: s._id, subjectName: s.subjectName, gradeLevel: s.gradeLevel, sectionName: s.sectionName,
        coveragePct: s.coveragePct, teacherName: s.teacherName,
      })),
    };
  }

  // ── Coverage report ─────────────────────────────────────────
  async getCoverageReport(tenantId: string, query: SyllabusQueryDto) {
    const list = await this.findAll(tenantId, query);
    return (list as any[]).map((s) => ({
      _id: s._id,
      subjectName: s.subjectName,
      gradeLevel: s.gradeLevel,
      sectionName: s.sectionName,
      teacherName: s.teacherName,
      totalTopics: s.totalTopics,
      coveredTopics: s.coveredTopics,
      coveragePct: s.coveragePct,
      trackStatus: s.trackStatus,
      status: s.status,
      lastTrackedAt: s.lastTrackedAt,
    }));
  }
}

function isBlankSection(v: unknown): boolean {
  return v === null || (typeof v === 'string' && !v.trim());
}
