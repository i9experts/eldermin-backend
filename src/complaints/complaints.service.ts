import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Cron, CronExpression } from '@nestjs/schedule';
import {
  ComplaintCaseType, ComplaintCaseTypeDocument,
  ComplaintCase, ComplaintCaseDocument,
} from './schemas/complaint.schema';
import { Staff, StaffDocument } from '../modules/hr/schemas/staff.schema';
import { Student, StudentDocument } from '../students/schemas/student.schema';
import { EmailService } from '../email/email.service';
import { assertStudentAccess, buildInclusiveCampusFilter, ScopedUser } from '../auth/scope.util';
import { NON_STAFF_ROLES } from '../auth/admin-role-sets';

const paged = (p = 1, l = 20) => ({ skip: (p - 1) * l, limit: l });

@Injectable()
export class ComplaintsService {
  private logger = new Logger('ComplaintsService');

  constructor(
    @InjectModel(ComplaintCaseType.name) private caseTypeModel: Model<ComplaintCaseTypeDocument>,
    @InjectModel(ComplaintCase.name) private caseModel: Model<ComplaintCaseDocument>,
    @InjectModel(Staff.name) private staffModel: Model<StaffDocument>,
    private emailService: EmailService,
    // appended last: existing specs construct this service positionally
    @InjectModel(Student.name) private studentModel: Model<StudentDocument>,
  ) {}

  // ── Case Types (setup) ──────────────────────────────────────
  async getCaseTypes(schoolSlug: string) {
    return this.caseTypeModel.find({ schoolSlug, isActive: true }).sort({ caseGroup: 1, name: 1 }).lean();
  }

  /** Parent/student view of the categories: this school's ACTIVE case types, only what a parent needs to pick one (no SLA, escalation or assignee data). */
  async getCaseTypesForNonStaff(schoolSlug: string) {
    const rows: any[] = await this.caseTypeModel.find({ schoolSlug, isActive: true }).select('_id caseGroup name description').sort({ caseGroup: 1, name: 1 }).lean();
    return rows.map((r) => ({ _id: r._id, caseGroup: r.caseGroup, name: r.name, description: r.description ?? null }));
  }

  async createCaseType(schoolSlug: string, data: any) {
    return this.caseTypeModel.create({ ...data, schoolSlug });
  }

  async updateCaseType(id: string, schoolSlug: string, data: any) {
    const updated = await this.caseTypeModel.findOneAndUpdate({ _id: id, schoolSlug }, { $set: data }, { new: true });
    if (!updated) throw new NotFoundException('Case type not found');
    return updated;
  }

  // ── Cases ────────────────────────────────────────────────────
  /** Parent / student (non-staff) token? */
  static isNonStaff(user?: ScopedUser): boolean {
    const role = String((user as any)?.role || (user as any)?.primaryRole || '');
    return !role || NON_STAFF_ROLES.includes(role as any);
  }

  /**
   * What a parent/student may set when filing a case: the text, an optional case type and (for a parent) one of their OWN linked children.
   * Everything staff-side (priority, SLA, assignee, designation, requester identity, campus, status) is dropped or derived from the token, so a
   * parent cannot route a case to a named staff member, shorten its SLA or file it in someone else's name.
   */
  private sanitiseNonStaffCase(data: any, user: ScopedUser): any {
    const title = String(data?.title ?? '').trim().slice(0, 200);
    const description = String(data?.description ?? '').trim().slice(0, 5000);
    if (!title || !description) throw new BadRequestException('A title and a description are required.');
    const out: any = {
      title, description,
      caseTypeId: data?.caseTypeId ? String(data.caseTypeId) : undefined,
      caseGroup: String(data?.caseGroup ?? 'Parent feedback').slice(0, 80), caseType: String(data?.caseType ?? 'Feedback').slice(0, 80),
      raisedByType: (user as any).role === 'student' ? 'student' : 'parent',
      raisedByName: (user as any).name || 'Parent',
      priority: 'medium',
      // the parent app asks for a week (168 h); a parent can lengthen the default SLA but never shorten it below 48 h (nor push it past 30 days)
      slaHours: Math.min(720, Math.max(48, Number(data?.slaHours) || 48)),
    };
    if (data?.studentId) {
      if (!Types.ObjectId.isValid(String(data.studentId))) throw new BadRequestException('Invalid student id');
      assertStudentAccess(user, String(data.studentId));       // a parent: one of their linked children, else 403
      out.studentId = String(data.studentId); // studentName is derived from the student record in createCase, never taken from the client
    }
    if (out.caseTypeId && !Types.ObjectId.isValid(out.caseTypeId)) throw new BadRequestException('Invalid complaint category.');
    return out;
  }

  async createCase(schoolSlug: string, rawData: any, requestingUser?: ScopedUser) {
    const nonStaff = ComplaintsService.isNonStaff(requestingUser);
    const data = nonStaff ? this.sanitiseNonStaffCase(rawData, requestingUser as ScopedUser) : rawData;
    let slaHours = data.slaHours || 48;
    let caseGroup = data.caseGroup, caseType = data.caseType;
    let defaultAssigneeDesignation: string | undefined;

    // A parent/student token carries no campus, so a case about a child takes that child's campus: otherwise a campus-scoped
    // principal's Complaints board would never list it.
    let studentCampusId: Types.ObjectId | null = null;
    if (nonStaff && data.studentId) {
      const st: any = await this.studentModel.findOne({ _id: data.studentId, schoolSlug }).select('firstName lastName campusId').lean();
      if (!st) throw new BadRequestException('Student not found.');
      data.studentName = `${st.firstName || ''} ${st.lastName || ''}`.trim();
      if (st.campusId && Types.ObjectId.isValid(String(st.campusId))) studentCampusId = new Types.ObjectId(String(st.campusId));
    }

    if (data.caseTypeId) {
      const type = await this.caseTypeModel.findOne({ _id: data.caseTypeId, schoolSlug, isActive: true }).lean();
      if (!type && nonStaff) throw new BadRequestException('That complaint category is not available.');
      if (type) {
        slaHours = (type as any).slaHours;
        caseGroup = (type as any).caseGroup;
        caseType = (type as any).name;
        defaultAssigneeDesignation = (type as any).defaultAssigneeDesignation;
      }
    }

    let assignedToName = data.assignedToName;
    const assignedDesignation = data.assignedDesignation || defaultAssigneeDesignation;
    if (data.assignedToId) {
      const staff = await this.staffModel.findById(data.assignedToId).lean();
      if (staff) assignedToName = `${(staff as any).firstName || ''} ${(staff as any).lastName || ''}`.trim();
    }

    const dueBy = new Date(Date.now() + slaHours * 60 * 60 * 1000);

    const complaintCase = new this.caseModel({
      caseTypeId: data.caseTypeId || null,
      caseGroup, caseType,
      title: data.title, description: data.description,
      raisedByType: data.raisedByType || 'parent',
      raisedByName: data.raisedByName, raisedByPhone: nonStaff ? undefined : data.raisedByPhone, raisedByEmail: nonStaff ? undefined : data.raisedByEmail,
      raisedByUserId: requestingUser?.userId && Types.ObjectId.isValid(String(requestingUser.userId)) ? new Types.ObjectId(String(requestingUser.userId)) : null,
      studentId: data.studentId || null, studentName: data.studentName,
      priority: data.priority || 'medium',
      assignedToId: data.assignedToId || null, assignedToName, assignedDesignation,
      status: 'open',
      slaHours, dueBy,
      schoolSlug,
      campusId: requestingUser?.campusId ? new Types.ObjectId(requestingUser.campusId) : (nonStaff ? studentCampusId : (data.campusId ? new Types.ObjectId(data.campusId) : null)),
    });
    await complaintCase.save();

    // Notify on assigning - real attempt, honestly logged.
    if (data.assignedToId) {
      const staff = await this.staffModel.findById(data.assignedToId).lean();
      if ((staff as any)?.email) {
        const result = await this.emailService.sendEmail({
          to: (staff as any).email,
          subject: `New case assigned: ${complaintCase.caseNumber} — ${complaintCase.title}`,
          html: `<p>A new case has been assigned to you.</p><p><strong>${complaintCase.title}</strong></p><p>${complaintCase.description}</p><p>Priority: ${complaintCase.priority} | Due by: ${dueBy.toLocaleString()}</p>`,
        });
        complaintCase.notifiedAssignmentAt = new Date();
        complaintCase.notifiedAssignmentStatus = result.sent ? 'sent' : 'failed';
      } else {
        complaintCase.notifiedAssignmentStatus = 'no email on file for assignee';
      }
      await complaintCase.save();
    }

    return complaintCase;
  }

  async getCases(schoolSlug: string, query: any, requestingUser?: ScopedUser) {
    const { page = 1, limit = 20, status, priority, caseGroup, assignedToId, overdue, campusId: requestedCampusId } = query;
    const { skip } = paged(page, limit);
    const filter: any = { schoolSlug };
    if (status) filter.status = status;
    if (priority) filter.priority = priority;
    if (caseGroup) filter.caseGroup = caseGroup;
    if (assignedToId) filter.assignedToId = new Types.ObjectId(assignedToId);
    if (overdue === 'true') { filter.status = { $ne: 'closed' }; filter.dueBy = { $lt: new Date() }; }
    // Campus-scoped staff see their campus's cases AND cases with no campus (e.g. general feedback a parent filed about no particular child).
    const campusFilter = requestingUser ? buildInclusiveCampusFilter(requestingUser, requestedCampusId) : (requestedCampusId ? { campusId: requestedCampusId } : null);
    if (campusFilter) Object.assign(filter, campusFilter);

    const [data, total] = await Promise.all([
      this.caseModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit),
      this.caseModel.countDocuments(filter),
    ]);
    return { data, meta: { total, page, limit, pages: Math.ceil(total / limit) } };
  }

  /** What a parent/student sees of a case they filed: no assignee, escalations, internal remarks, notification outcomes or campus. */
  private mineView(c: any) {
    return {
      id: String(c._id), caseNumber: c.caseNumber, title: c.title, description: c.description, status: c.status,
      caseGroup: c.caseGroup, caseType: c.caseType, priority: c.priority, studentId: c.studentId ? String(c.studentId) : null, studentName: c.studentName || null,
      createdAt: c.createdAt, dueBy: c.dueBy, closedAt: c.closedAt || null,
      // `resolution` is the original key (kept for older app builds); `resolutionNotes` is the same text under the field's real name
      resolution: c.status === 'closed' ? (c.resolutionNotes || null) : null,
      resolutionNotes: c.status === 'closed' ? (c.resolutionNotes || null) : null,
    };
  }

  /** GET /complaints/mine: the caller's OWN cases only (filed by their account, in their school). */
  async getMyCases(schoolSlug: string, user: ScopedUser, page = 1, limit = 20) {
    const uid = user?.userId;
    if (!uid || !Types.ObjectId.isValid(String(uid))) throw new ForbiddenException('No account context.');
    const l = Math.min(50, Math.max(1, Number(limit) || 20));
    const p = Math.max(1, Number(page) || 1);
    const filter = { schoolSlug, raisedByUserId: new Types.ObjectId(String(uid)) };
    const [rows, total] = await Promise.all([
      this.caseModel.find(filter).sort({ createdAt: -1 }).skip((p - 1) * l).limit(l).lean(),
      this.caseModel.countDocuments(filter),
    ]);
    return { items: rows.map((c: any) => this.mineView(c)), page: p, limit: l, total, hasMore: (p - 1) * l + rows.length < total };
  }

  async getMyCase(id: string, schoolSlug: string, user: ScopedUser) {
    const uid = user?.userId;
    if (!uid || !Types.ObjectId.isValid(String(uid))) throw new ForbiddenException('No account context.');
    if (!Types.ObjectId.isValid(String(id))) throw new BadRequestException('Invalid case id');
    // someone else's case, another school's case and a missing case are all the same 404
    const c: any = await this.caseModel.findOne({ _id: id, schoolSlug, raisedByUserId: new Types.ObjectId(String(uid)) }).lean();
    if (!c) throw new NotFoundException('Case not found');
    return this.mineView(c);
  }

  async getCaseById(id: string, schoolSlug: string) {
    const c = await this.caseModel.findOne({ _id: id, schoolSlug }).lean();
    if (!c) throw new NotFoundException('Case not found');
    return c;
  }

  /** Case Ageing - how long each open case has been sitting, matching EDAP's own "Case Ageing" report. */
  async getAgingReport(schoolSlug: string, requestingUser?: ScopedUser) {
    const filter: any = { schoolSlug, status: { $ne: 'closed' } };
    const campusFilter = requestingUser ? buildInclusiveCampusFilter(requestingUser, undefined) : null;
    if (campusFilter) Object.assign(filter, campusFilter);

    const cases = await this.caseModel.find(filter).lean();
    const now = Date.now();
    const buckets = { '0-1_days': 0, '1-3_days': 0, '3-7_days': 0, '7+_days': 0 };
    let overdueCount = 0;
    for (const c of cases as any[]) {
      const ageDays = (now - new Date((c as any).createdAt).getTime()) / (1000 * 60 * 60 * 24);
      if (ageDays <= 1) buckets['0-1_days']++;
      else if (ageDays <= 3) buckets['1-3_days']++;
      else if (ageDays <= 7) buckets['3-7_days']++;
      else buckets['7+_days']++;
      if (new Date(c.dueBy).getTime() < now) overdueCount++;
    }
    return { totalOpen: cases.length, overdueCount, buckets };
  }

  // ── Case actions ─────────────────────────────────────────────
  async addRemark(id: string, schoolSlug: string, text: string, addedBy: string) {
    const c = await this.caseModel.findOneAndUpdate(
      { _id: id, schoolSlug },
      { $push: { remarks: { text, addedBy, addedAt: new Date() } }, $set: { status: 'in_process' } },
      { new: true },
    );
    if (!c) throw new NotFoundException('Case not found');
    return c;
  }

  async reassignCase(id: string, schoolSlug: string, newAssigneeId: string, reassignedBy: string, reason?: string) {
    const c = await this.caseModel.findOne({ _id: id, schoolSlug });
    if (!c) throw new NotFoundException('Case not found');
    const staff = await this.staffModel.findById(newAssigneeId).lean();
    if (!staff) throw new NotFoundException('New assignee not found');
    const newName = `${(staff as any).firstName || ''} ${(staff as any).lastName || ''}`.trim();

    c.reassignments.push({ fromName: c.assignedToName, toName: newName, reassignedBy, reassignedAt: new Date(), reason } as any);
    c.assignedToId = new Types.ObjectId(newAssigneeId);
    c.assignedToName = newName;
    await c.save();

    if ((staff as any).email) {
      await this.emailService.sendEmail({
        to: (staff as any).email,
        subject: `Case reassigned to you: ${c.caseNumber} — ${c.title}`,
        html: `<p>Case <strong>${c.caseNumber}</strong> (${c.title}) has been reassigned to you${reason ? ` — reason: ${reason}` : ''}.</p>`,
      });
    }
    return c;
  }

  async closeCase(id: string, schoolSlug: string, resolutionNotes: string, closedBy: string) {
    const c = await this.caseModel.findOneAndUpdate(
      { _id: id, schoolSlug },
      { $set: { status: 'closed', closedAt: new Date(), closedBy, resolutionNotes } },
      { new: true },
    );
    if (!c) throw new NotFoundException('Case not found');
    return c;
  }

  async reopenCase(id: string, schoolSlug: string) {
    const c = await this.caseModel.findOneAndUpdate(
      { _id: id, schoolSlug, status: 'closed' },
      { $set: { status: 'in_process' }, $unset: { closedAt: '', closedBy: '' } },
      { new: true },
    );
    if (!c) throw new NotFoundException('Case not found or not closed');
    return c;
  }

  /**
   * Hourly automated escalation pass, mirroring the same @Cron pattern
   * as the fee defaulter reminder engine - matches EDAP's "Escalation
   * within (Days, Hours, Minutes)" with well-defined durations per case
   * type.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async runEscalations() {
    const overdueCases = await this.caseModel.find({ status: { $ne: 'closed' }, dueBy: { $lt: new Date() } });
    let escalated = 0;

    for (const c of overdueCases) {
      const type = c.caseTypeId ? await this.caseTypeModel.findById(c.caseTypeId).lean() : null;
      const ladder = (type as any)?.escalationLevels || [];
      const nextLevel = ladder[c.currentEscalationLevel];
      if (!nextLevel) continue; // no further escalation configured

      const hoursSinceRaised = (Date.now() - new Date((c as any).createdAt).getTime()) / (1000 * 60 * 60);
      if (hoursSinceRaised < nextLevel.afterHours) continue; // not due for this level yet

      const notificationStatus = nextLevel.notifyName
        ? 'escalation logged (no email lookup configured for this level)'
        : 'no notify target configured';

      c.currentEscalationLevel += 1;
      c.escalations.push({
        level: c.currentEscalationLevel, escalatedAt: new Date(),
        notifiedName: nextLevel.notifyName, notificationStatus,
      } as any);
      await c.save();
      escalated++;
    }

    this.logger.log(`Case escalation run: ${escalated} case(s) escalated.`);
    return { escalated };
  }
}
