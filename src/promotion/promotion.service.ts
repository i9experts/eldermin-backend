import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { PromotionBatch, PromotionBatchDocument, PROMOTION_ACTIONS, PromotionAction, StudentPlacement } from './promotion-batch.schema';
import { orderGrades, suggestNext, byName, GradeLite } from './promotion.util';
import { Student, StudentDocument } from '../students/schemas/student.schema';
import { AcademicHistoryRecord, AcademicHistoryRecordDocument } from '../students/schemas/academic-history-record.schema';
import { AcademicYear, Campus, Grade } from '../organization/schemas/organization.schema';
import { ReportCard } from '../assessments/schemas/assessment.schema';
import { TermReportCard } from '../assessments/schemas/term-report-card.schema';
import { sameGrade, sameSection, gradeMatcher, sectionMatcher } from '../common/utils/class-match.util';

export const MAX_DECISIONS_PER_REQUEST = 500;

export interface PromotionCtx { schoolSlug: string; userName: string }
export interface Decision { studentId: string; action: PromotionAction; toGrade?: string; toSection?: string }

const str = (v: any) => (v === null || v === undefined ? '' : String(v)).trim();
const fullName = (s: any) => `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Unnamed student';

@Injectable()
export class PromotionService {
  constructor(
    @InjectModel(PromotionBatch.name) private batchModel: Model<PromotionBatchDocument>,
    @InjectModel(Student.name) private studentModel: Model<StudentDocument>,
    @InjectModel(AcademicHistoryRecord.name) private historyModel: Model<AcademicHistoryRecordDocument>,
    @InjectModel(AcademicYear.name) private yearModel: Model<any>,
    @InjectModel(Grade.name) private gradeModel: Model<any>,
    @InjectModel(Campus.name) private campusModel: Model<any>,
    @InjectModel(TermReportCard.name) private termCardModel: Model<any>,
    @InjectModel(ReportCard.name) private reportCardModel: Model<any>,
  ) {}

  // ── Years ────────────────────────────────────────────────────────────────
  private async years(schoolSlug: string, fromYear: string, toYear: string) {
    if (!fromYear || !toYear) throw new BadRequestException('Choose the year to promote from and the year to promote into');
    if (fromYear === toYear) throw new BadRequestException('The two years must be different');
    const [from, to] = await Promise.all([
      this.yearModel.findOne({ schoolSlug, name: fromYear }).lean(),
      this.yearModel.findOne({ schoolSlug, name: toYear }).lean(),
    ]);
    if (!to) throw new BadRequestException(`Academic year ${toYear} doesn't exist yet. Create it in Institution → Academic Years first.`);
    if (from && new Date((to as any).startDate) <= new Date((from as any).startDate)) {
      throw new BadRequestException(`${toYear} starts before ${fromYear}. Students can only be promoted into a later year.`);
    }
    return { from, to };
  }

  private async orderedGrades(schoolSlug: string): Promise<(GradeLite & { name: string })[]> {
    const grades = await this.gradeModel.find({ schoolSlug, isActive: { $ne: false } }, { name: 1, displayOrder: 1, campusId: 1, sections: 1 }).lean();
    return orderGrades(grades as any);
  }

  /** Latest result per student for the year: last term report card, else latest exam report card. */
  private async results(schoolSlug: string, year: string, ids: any[]) {
    const out = new Map<string, { result?: string; percentage?: number; grade?: string; position?: number; source: string }>();
    const terms = await this.termCardModel.find({ schoolSlug, academicYear: year, studentId: { $in: ids } },
      { studentId: 1, term: 1, overallResult: 1, overallPercentage: 1, overallGrade: 1, classPosition: 1, updatedAt: 1 })
      .sort({ term: -1, updatedAt: -1 }).lean();
    for (const t of terms as any[]) {
      const k = String(t.studentId);
      if (!out.has(k)) out.set(k, { result: t.overallResult, percentage: t.overallPercentage, grade: t.overallGrade, position: t.classPosition, source: `${t.term} report card` });
    }
    const missing = ids.filter((id) => !out.has(String(id)));
    if (missing.length) {
      const cards = await this.reportCardModel.find({ schoolSlug, academicYear: year, studentId: { $in: missing } },
        { studentId: 1, assessmentTitle: 1, assessmentType: 1, overallResult: 1, overallPercentage: 1, overallGrade: 1, classPosition: 1, createdAt: 1 })
        .sort({ createdAt: -1 }).lean();
      // A final exam beats a later class test.
      const ranked = [...(cards as any[])].sort((a, b) => Number(b.assessmentType === 'final_exam') - Number(a.assessmentType === 'final_exam'));
      for (const c of ranked) {
        const k = String(c.studentId);
        if (!out.has(k)) out.set(k, { result: c.overallResult, percentage: c.overallPercentage, grade: c.overallGrade, position: c.classPosition, source: c.assessmentTitle });
      }
    }
    return out;
  }

  // ── Plan ─────────────────────────────────────────────────────────────────
  /** Every class to move, with a suggested target and a suggested action per student. Saves nothing. */
  async plan(schoolSlug: string, fromYear: string, toYear: string) {
    await this.years(schoolSlug, fromYear, toYear);
    const [grades, campuses, students, open] = await Promise.all([
      this.orderedGrades(schoolSlug),
      this.campusModel.find({ schoolSlug }, { name: 1 }).lean(),
      this.studentModel.find({ schoolSlug, status: 'active', currentAcademicYear: { $ne: toYear } },
        { firstName: 1, lastName: 1, grNo: 1, admissionNumber: 1, currentGrade: 1, currentSection: 1, currentRollNumber: 1, currentAcademicYear: 1, campusId: 1 }).lean(),
      this.batchModel.findOne({ schoolSlug, toYear, status: 'in_progress' }, { _id: 1, fromYear: 1 }).lean(),
    ]);
    const campusName = new Map((campuses as any[]).map((c) => [String(c._id), c.name]));
    const results = await this.results(schoolSlug, fromYear, (students as any[]).map((s) => s._id));
    const gradeIndex = (g: string) => { const i = grades.findIndex((x) => sameGrade(x.name, g)); return i < 0 ? 9999 : i; };

    const classes = new Map<string, any>();
    for (const s of students as any[]) {
      const key = `${s.campusId || ''}|${str(s.currentGrade).toLowerCase()}|${str(s.currentSection).toLowerCase()}`;
      if (!classes.has(key)) {
        const sug = suggestNext(grades, s.currentGrade, s.currentSection, s.campusId);
        classes.set(key, {
          key, campusId: s.campusId ? String(s.campusId) : null, campusName: campusName.get(String(s.campusId)) || null,
          grade: str(s.currentGrade), section: str(s.currentSection),
          toGrade: sug.toGrade, toSection: sug.toSection, unknownGrade: sug.unknownGrade, isTopClass: !sug.toGrade && !sug.unknownGrade,
          students: [],
        });
      }
      const cls = classes.get(key);
      const r = results.get(String(s._id)) || null;
      cls.students.push({
        id: String(s._id), name: fullName(s), grNo: s.grNo || s.admissionNumber || '', rollNumber: s.currentRollNumber || '',
        result: r,
        suggested: cls.isTopClass ? 'graduate' : r?.result === 'fail' ? 'retain' : 'promote',
        yearNote: s.currentAcademicYear && s.currentAcademicYear !== fromYear ? `Recorded as ${s.currentAcademicYear}` : !s.currentAcademicYear ? 'No year recorded' : undefined,
      });
    }
    const list = [...classes.values()]
      .map((c) => ({ ...c, students: c.students.sort((a: any, b: any) => a.name.localeCompare(b.name, 'en', { numeric: true })) }))
      .sort((a, b) => (gradeIndex(a.grade) - gradeIndex(b.grade)) || str(a.campusName).localeCompare(str(b.campusName)) || a.section.localeCompare(b.section));
    return {
      fromYear, toYear,
      inProgressBatchId: open ? String((open as any)._id) : null,
      grades: grades.map((g) => ({ name: g.name, campusId: g.campusId ? String(g.campusId) : null, sections: (g.sections || []).filter((x) => x.isActive !== false).map((x) => x.name) })),
      classes: list,
      totals: { students: (students as any[]).length, classes: list.length },
    };
  }

  // ── Commit ───────────────────────────────────────────────────────────────
  /**
   * Moves students into the new year. Called class by class from the web;
   * every call after the first passes batchId. Roll numbers are settled
   * afterwards by finish(), once every class has moved.
   */
  async commit(ctx: PromotionCtx, fromYear: string, toYear: string, decisions: Decision[], batchId?: string) {
    if (!Array.isArray(decisions) || !decisions.length) throw new BadRequestException('No students to promote');
    if (decisions.length > MAX_DECISIONS_PER_REQUEST) throw new BadRequestException(`Send at most ${MAX_DECISIONS_PER_REQUEST} students per request`);
    await this.years(ctx.schoolSlug, fromYear, toYear);
    let batch: PromotionBatchDocument | null;
    if (batchId) {
      batch = await this.batchModel.findOne({ _id: batchId, schoolSlug: ctx.schoolSlug });
      if (!batch) throw new NotFoundException('Promotion not found');
      if (batch.status !== 'in_progress' || batch.fromYear !== fromYear || batch.toYear !== toYear) throw new BadRequestException('This promotion is already finished');
    } else {
      const open = await this.batchModel.findOne({ schoolSlug: ctx.schoolSlug, toYear, status: 'in_progress' }, { _id: 1 }).lean();
      if (open) throw new BadRequestException('A promotion into this year is already in progress. Finish it or undo it first.');
      batch = await this.batchModel.create({ schoolSlug: ctx.schoolSlug, fromYear, toYear, createdBy: ctx.userName });
    }

    const ids = decisions.map((d) => d.studentId).filter((id) => Types.ObjectId.isValid(String(id)));
    const [students, grades, results, existingHistory] = await Promise.all([
      this.studentModel.find({ _id: { $in: ids }, schoolSlug: ctx.schoolSlug },
        { firstName: 1, lastName: 1, status: 1, currentGrade: 1, currentSection: 1, currentRollNumber: 1, currentAcademicYear: 1 }).lean(),
      this.orderedGrades(ctx.schoolSlug),
      this.results(ctx.schoolSlug, fromYear, ids),
      this.historyModel.find({ schoolSlug: ctx.schoolSlug, studentId: { $in: ids }, yearLabel: fromYear }, { studentId: 1 }).lean(),
    ]);
    const byId = new Map((students as any[]).map((s) => [String(s._id), s]));
    const hasHistory = new Set((existingHistory as any[]).map((h) => String(h.studentId)));
    const errors: { studentId: string; name: string; message: string }[] = [];
    const ops: any[] = [];
    const history: any[] = [];
    const changes: any[] = [];
    const seen = new Set<string>();
    const count = { promote: 0, retain: 0, graduate: 0 };

    for (const d of decisions) {
      const s: any = byId.get(String(d.studentId));
      const fail = (message: string) => errors.push({ studentId: String(d.studentId), name: s ? fullName(s) : 'Unknown student', message });
      if (!s) { fail('Student not found'); continue; }
      if (seen.has(String(s._id))) { fail('Listed twice'); continue; }
      seen.add(String(s._id));
      if (!(PROMOTION_ACTIONS as readonly string[]).includes(d.action)) { fail(`Unknown action "${d.action}"`); continue; }
      if (s.status !== 'active') { fail(`Student is ${s.status}, not active`); continue; }
      if (s.currentAcademicYear === toYear) { fail(`Already in ${toYear}`); continue; }

      const before: StudentPlacement = { grade: str(s.currentGrade), section: str(s.currentSection), rollNumber: str(s.currentRollNumber), academicYear: str(s.currentAcademicYear), status: s.status };
      let after: StudentPlacement;
      if (d.action === 'graduate') {
        after = { ...before, status: 'graduated' };
      } else {
        const targetName = d.action === 'retain' ? (str(d.toGrade) || before.grade) : str(d.toGrade);
        if (!targetName) { fail('Choose the class to promote into'); continue; }
        const g = grades.find((x) => sameGrade(x.name, targetName));
        if (!g && d.action === 'promote') { fail(`Class "${targetName}" doesn't exist in Classes & Sections`); continue; }
        const secs = (g?.sections || []).filter((x) => x.isActive !== false).map((x) => x.name);
        const wanted = d.toSection !== undefined ? str(d.toSection) : (d.action === 'retain' ? before.section : '');
        let section = wanted;
        if (secs.length) {
          const hit = secs.find((x) => sameSection(x, wanted));
          if (!hit) { fail(wanted ? `${g!.name} has no section "${wanted}"` : `Choose a section of ${g!.name}`); continue; }
          section = hit;
        }
        after = { grade: g?.name ?? targetName, section, rollNumber: before.rollNumber, academicYear: toYear, status: 'active' };
      }

      ops.push({ updateOne: {
        filter: { _id: s._id, schoolSlug: ctx.schoolSlug, status: 'active', currentAcademicYear: s.currentAcademicYear ?? null },
        update: { $set: { currentGrade: after.grade, currentSection: after.section, currentAcademicYear: after.academicYear, status: after.status } },
      } });
      const r = results.get(String(s._id));
      let historyRecordId: string | undefined;
      // A record a teacher already wrote for this year is left as it is.
      if (!hasHistory.has(String(s._id))) {
        const _id = new Types.ObjectId();
        historyRecordId = String(_id);
        history.push({
          _id, schoolSlug: ctx.schoolSlug, studentId: s._id, yearLabel: fromYear,
          gradeLevelName: before.grade, sectionName: before.section,
          finalResult: r?.result === 'pass' || r?.result === 'fail' ? r.result : undefined,
          finalPercentage: r?.percentage, finalGrade: r?.grade, classRank: r?.position,
          promotionStatus: d.action === 'promote' ? 'promoted' : d.action === 'retain' ? 'retained' : 'graduated',
          isLocked: true, promotionBatchId: String(batch._id),
        });
      }
      changes.push({ studentId: String(s._id), name: fullName(s), action: d.action, before, after, historyRecordId });
      count[d.action]++;
    }

    if (ops.length) {
      const res = await this.studentModel.bulkWrite(ops, { ordered: false });
      // Someone changed a student between loading and writing - leave them out.
      if ((res as any).matchedCount !== undefined && (res as any).matchedCount < ops.length) {
        const fresh = await this.studentModel.find({ _id: { $in: changes.map((c) => c.studentId) } }, { currentAcademicYear: 1, status: 1, currentGrade: 1 }).lean();
        const moved = new Map((fresh as any[]).map((f) => [String(f._id), f]));
        for (let i = changes.length - 1; i >= 0; i--) {
          const c = changes[i], f: any = moved.get(c.studentId);
          if (!f || f.currentAcademicYear !== c.after.academicYear || f.status !== c.after.status) {
            errors.push({ studentId: c.studentId, name: c.name, message: 'Changed by someone else while promoting. Try again.' });
            count[c.action as PromotionAction]--;
            const h = history.findIndex((x) => String(x.studentId) === c.studentId);
            if (h >= 0) history.splice(h, 1);
            changes.splice(i, 1);
          }
        }
      }
    }
    if (history.length) await this.historyModel.insertMany(history, { ordered: false });
    await this.batchModel.updateOne({ _id: batch._id }, {
      $push: { changes: { $each: changes } },
      $inc: { promoted: count.promote, retained: count.retain, graduated: count.graduate },
    });
    return { batchId: String(batch._id), promoted: count.promote, retained: count.retain, graduated: count.graduate, errors };
  }

  // ── Finish ───────────────────────────────────────────────────────────────
  /** Settles roll numbers in every new class and optionally makes the new year current. */
  async finish(ctx: PromotionCtx, batchId: string, opts: { rollNumbers?: string; makeCurrent?: boolean }) {
    const batch = await this.batchModel.findOne({ _id: batchId, schoolSlug: ctx.schoolSlug });
    if (!batch) throw new NotFoundException('Promotion not found');
    if (batch.status !== 'in_progress') throw new BadRequestException('This promotion is already finished');
    const mode = ['alphabetical', 'keep', 'clear'].includes(str(opts.rollNumbers)) ? str(opts.rollNumbers) : 'alphabetical';
    const moved = batch.changes.filter((c) => c.action !== 'graduate');
    const notes: string[] = [];

    if (mode !== 'keep' && moved.length) {
      const students = await this.studentModel.find({ _id: { $in: moved.map((c) => c.studentId) } }, { firstName: 1, lastName: 1 }).lean();
      const nameOf = new Map((students as any[]).map((s) => [String(s._id), s]));
      const groups = new Map<string, typeof moved>();
      for (const c of moved) {
        const k = `${c.after.grade.toLowerCase()}|${c.after.section.toLowerCase()}`;
        groups.set(k, [...(groups.get(k) || []), c]);
      }
      const ops: any[] = [];
      const newRoll = new Map<string, string>();
      for (const list of groups.values()) {
        let next = 1;
        if (mode === 'alphabetical') {
          // Start after anyone already in the class this year (new admissions).
          const ids = list.map((c) => new Types.ObjectId(c.studentId));
          const filter: any = { schoolSlug: ctx.schoolSlug, status: 'active', currentAcademicYear: batch.toYear, currentGrade: gradeMatcher(list[0].after.grade), _id: { $nin: ids } };
          if (list[0].after.section) filter.currentSection = sectionMatcher(list[0].after.section);
          const others = await this.studentModel.find(filter, { currentRollNumber: 1 }).lean();
          const nums = (others as any[]).map((o) => parseInt(str(o.currentRollNumber), 10)).filter((n) => Number.isFinite(n));
          next = (nums.length ? Math.max(...nums) : 0) + 1;
          list.sort((a, b) => byName(nameOf.get(a.studentId) || {}, nameOf.get(b.studentId) || {}));
        }
        for (const c of list) {
          const roll = mode === 'alphabetical' ? String(next++) : '';
          newRoll.set(c.studentId, roll);
          ops.push({ updateOne: { filter: { _id: new Types.ObjectId(c.studentId), schoolSlug: ctx.schoolSlug, currentAcademicYear: batch.toYear }, update: { $set: { currentRollNumber: roll } } } });
        }
      }
      if (ops.length) await this.studentModel.bulkWrite(ops, { ordered: false });
      batch.changes.forEach((c) => { if (newRoll.has(c.studentId)) c.after = { ...c.after, rollNumber: newRoll.get(c.studentId)! }; });
      batch.markModified('changes');
    }

    if (opts.makeCurrent) {
      await this.yearModel.updateMany({ schoolSlug: ctx.schoolSlug }, { $set: { isCurrent: false } });
      await this.yearModel.updateOne({ schoolSlug: ctx.schoolSlug, name: batch.toYear }, { $set: { isCurrent: true } });
      batch.madeCurrent = true;
      notes.push(`${batch.toYear} is now the current academic year`);
    }
    batch.rollNumbers = mode;
    batch.status = 'completed';
    batch.completedAt = new Date();
    batch.notes.push(...notes);
    await batch.save();
    return { batchId: String(batch._id), promoted: batch.promoted, retained: batch.retained, graduated: batch.graduated, notes };
  }

  // ── History & undo ───────────────────────────────────────────────────────
  async listBatches(schoolSlug: string) {
    return this.batchModel.find({ schoolSlug }, { changes: 0 }).sort({ createdAt: -1 }).limit(50).lean();
  }

  async undo(ctx: PromotionCtx, batchId: string) {
    const batch = await this.batchModel.findOne({ _id: batchId, schoolSlug: ctx.schoolSlug });
    if (!batch) throw new NotFoundException('Promotion not found');
    if (batch.status === 'undone') throw new BadRequestException('This promotion was already undone');
    const ids = batch.changes.map((c) => new Types.ObjectId(c.studentId));
    const now = await this.studentModel.find({ _id: { $in: ids }, schoolSlug: ctx.schoolSlug },
      { currentGrade: 1, currentSection: 1, currentAcademicYear: 1, status: 1 }).lean();
    const cur = new Map((now as any[]).map((s) => [String(s._id), s]));
    const ops: any[] = [];
    const kept: string[] = [];
    for (const c of batch.changes) {
      const s: any = cur.get(c.studentId);
      const unchanged = s && str(s.currentGrade) === c.after.grade && str(s.currentSection) === c.after.section
        && str(s.currentAcademicYear) === c.after.academicYear && s.status === c.after.status;
      if (!unchanged) { kept.push(c.name); continue; }
      ops.push({ updateOne: {
        filter: { _id: new Types.ObjectId(c.studentId), schoolSlug: ctx.schoolSlug },
        update: { $set: { currentGrade: c.before.grade, currentSection: c.before.section, currentRollNumber: c.before.rollNumber, currentAcademicYear: c.before.academicYear, status: c.before.status } },
      } });
    }
    if (ops.length) await this.studentModel.bulkWrite(ops, { ordered: false });
    await this.historyModel.deleteMany({ schoolSlug: ctx.schoolSlug, promotionBatchId: String(batch._id) });
    const notes: string[] = [];
    if (kept.length) notes.push(`${kept.length} student(s) were changed after the promotion and were left as they are: ${kept.slice(0, 10).join(', ')}${kept.length > 10 ? '…' : ''}`);
    if (batch.madeCurrent) notes.push(`${batch.toYear} is still the current year. Change it in Academic Years if needed.`);
    batch.status = 'undone';
    batch.undoneAt = new Date();
    batch.undoneBy = ctx.userName;
    batch.notes.push(...notes);
    await batch.save();
    return { restored: ops.length, kept: kept.length, notes };
  }
}
