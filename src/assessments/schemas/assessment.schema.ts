// ============================================================
// ASSESSMENT SCHEMAS — Eldermin ERP | NestJS + MongoDB
// ============================================================

import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

// ============================================================
// ASSESSMENT (Exam / Test Definition)
// ============================================================
export type AssessmentDocument = Assessment & Document;

@Schema({ _id: false })
export class SubjectConfig {
  @Prop({ required: true }) subject: string;
  @Prop({ required: true }) totalMarks: number;
  @Prop({ default: 0 }) passingMarks: number;
  @Prop() examiner: string;
  @Prop() date: Date;
  @Prop() startTime: string;
  @Prop() duration: number; // minutes
  @Prop() venue: string;
  // LMS Phase 2 — self-paced online quiz. The ExamPaper already compiles
  // real Question Bank items into a graded set for this exact
  // subject/grade (built via the existing Paper Generation screen) - it
  // becomes the quiz's question set rather than a second "pick your
  // questions" flow being built just for online delivery.
  @Prop({ type: Types.ObjectId, ref: 'ExamPaper', default: null }) examPaperId: Types.ObjectId | null;
  @Prop({ default: 1 }) attemptsAllowed: number;
}
export const SubjectConfigSchema = SchemaFactory.createForClass(SubjectConfig);

@Schema({ timestamps: true, collection: 'assessments' })
export class Assessment {
  @Prop({ required: true }) title: string;
  @Prop() description: string;

  @Prop({
    enum: ['quiz','class_test','unit_test','mid_term','final_exam',
           'assignment','project','practical','oral'],
    required: true,
  })
  type: string;

  @Prop({ required: true }) grade: string;
  @Prop() section: string; // null = all sections
  @Prop({ required: true }) academicYear: string;
  @Prop() term: string; // Term 1, Term 2, Term 3

  @Prop({ type: [SubjectConfigSchema], default: [] })
  subjects: SubjectConfig[];

  @Prop({ required: true }) startDate: Date;
  @Prop() endDate: Date;

  @Prop({
    enum: ['draft','scheduled','ongoing','completed','result_published','cancelled'],
    default: 'draft',
  })
  status: string;

  @Prop({ default: false }) resultPublished: boolean;
  @Prop() resultPublishedAt: Date;
  @Prop() resultPublishedBy: string;

  @Prop({ default: false }) gradeCardsGenerated: boolean;

  // LMS Phase 2 — 'self_paced_online' lets a student take a subject's
  // quiz themselves (via Parent Portal) against the ExamPaper linked on
  // that subject's SubjectConfig.examPaperId, instead of a teacher always
  // entering marks by hand or scanning OMR sheets. Per-assessment, not
  // per-subject - a mixed assessment (some subjects online, some not)
  // just leaves examPaperId unset on the subjects staying teacher-marked.
  @Prop({ enum: ['teacher_marked', 'self_paced_online'], default: 'teacher_marked' }) deliveryMode: string;

  // Assessment Master Settings - which curriculum framework/board this
  // assessment is graded under (same CURRICULUM_FRAMEWORKS enum Curriculum
  // Intelligence uses). Set at creation (auto-suggested from the assessment's
  // subjects' own Curriculum records where resolvable, editable until report
  // cards are generated) and never changed afterwards - it decides which
  // AssessmentGradingScale gets snapshotted into `gradingScale` below the
  // first time report cards are generated. Optional at the schema level so
  // existing assessments created before this field existed stay valid; the
  // UI defaults new ones to a real value.
  @Prop() framework?: string;

  // Grading config - starts as the long-standing hardcoded fallback scale,
  // but is OVERWRITTEN with a snapshot of the school's AssessmentGradingScale
  // for this assessment's `framework` the first time generateReportCards runs
  // (see AssessmentService.resolveAndSnapshotGradingScale). Snapshotted, not
  // looked up live, so a later edit to the master scale never changes a
  // grade a parent already saw (Assessment Master Settings' "never
  // retroactive" rule) - this field IS the historical record.
  @Prop({
    type: Object,
    default: {
      'A+': { min: 90, gpa: 4.0 },
      'A':  { min: 80, gpa: 3.7 },
      'B+': { min: 70, gpa: 3.3 },
      'B':  { min: 60, gpa: 3.0 },
      'C':  { min: 50, gpa: 2.0 },
      'D':  { min: 40, gpa: 1.0 },
      'F':  { min: 0,  gpa: 0.0 },
    },
  })
  gradingScale: Record<string, { min: number; gpa: number }>;

  // True once `gradingScale` has actually been overwritten with a real
  // AssessmentGradingScale snapshot (see resolveAndSnapshotGradingScale) -
  // distinguishes "this assessment deliberately uses the plain default
  // scale" from "framework is set but no snapshot has run yet", so
  // generateReportCards knows whether it still needs to resolve+snapshot
  // (and potentially block) or can just reuse what's already here.
  @Prop({ default: false }) gradingScaleSnapshotted: boolean;

  @Prop() createdBy: string;
  @Prop({ required: true, index: true }) schoolSlug: string;
  // Denormalized from the creating user's own campus at creation time,
  // same convention as Syllabus/LessonPlan/BehaviourRecord elsewhere.
  @Prop({ type: Types.ObjectId, ref: 'Campus', default: null }) campusId: Types.ObjectId | null;
}

export const AssessmentSchema = SchemaFactory.createForClass(Assessment);
AssessmentSchema.index({ schoolSlug: 1, grade: 1, status: 1 });
AssessmentSchema.index({ schoolSlug: 1, academicYear: 1, type: 1 });
AssessmentSchema.index({ schoolSlug: 1, campusId: 1 });

// ============================================================
// QUESTION BANK
// ============================================================
export type QuestionDocument = Question & Document;

@Schema({ _id: true })
export class QuestionOption {
  @Prop({ required: true }) text: string;
  @Prop({ default: false }) isCorrect: boolean;
}
export const QuestionOptionSchema = SchemaFactory.createForClass(QuestionOption);

@Schema({ _id: false })
export class MatchingPair {
  @Prop({ required: true }) left: string;
  @Prop({ required: true }) right: string;
}
export const MatchingPairSchema = SchemaFactory.createForClass(MatchingPair);

@Schema({ timestamps: true, collection: 'question_bank' })
export class Question {
  @Prop({ required: true }) subject: string;
  @Prop({ required: true }) grade: string;
  @Prop() topic: string;
  @Prop() chapter: string;

  @Prop({
    enum: ['mcq','short','long','true_false','fill_blank','matching','tracing','counting'],
    required: true,
  })
  type: string;

  @Prop({
    enum: ['remember','understand','apply','analyze','evaluate','create'],
    default: 'understand',
  })
  bloomsLevel: string;

  @Prop({
    enum: ['easy','medium','hard'],
    default: 'medium',
  })
  difficulty: string;

  @Prop({ required: true }) questionText: string;
  @Prop() questionImage: string;

  @Prop({ type: [QuestionOptionSchema], default: [] })
  options: QuestionOption[];

  // For type: 'matching' - each pair's correct left/right correspondence.
  // The exam-paper PDF prints the right-hand column shuffled (seeded off
  // this question's _id so reprinting the same paper doesn't reshuffle
  // the answer key); this array is always stored in the unshuffled,
  // correct order.
  @Prop({ type: [MatchingPairSchema], default: [] })
  matchingPairs: MatchingPair[];

  // For type: 'tracing' - what the worksheet renders as a large dotted/
  // outlined guide for early-years learners to trace over.
  @Prop({ type: String, enum: ['letter', 'number', 'shape', 'word'], default: null })
  traceType: string | null;
  @Prop({ type: String, default: null }) traceContent: string | null; // e.g. 'A', '7', 'circle', 'Cat'

  // For type: 'counting' - an emoji repeated `correctCount` times, plus the
  // decoy/correct numbers printed for the child to circle.
  @Prop({ type: String, default: null }) countEmoji: string | null;
  @Prop({ type: Number, default: null }) correctCount: number | null;
  @Prop({ type: [Number], default: [] }) countOptions: number[];

  // Denormalized from the SNC ECE ontology (src/ece) when a question is
  // tagged against a real early-years standard/indicator - lets the
  // worksheet PDF print the standard's SLO code/text without an extra
  // lookup at render time.
  @Prop({ type: String, default: null }) eceStandardCode: string | null;
  @Prop({ type: String, default: null }) eceStandardText: string | null;
  @Prop({ type: Types.ObjectId, ref: 'ECEIndicator', default: null })
  eceIndicatorId: Types.ObjectId | null;

  @Prop() correctAnswer: string;     // for short/long/fill_blank
  @Prop() answerExplanation: string;
  @Prop({ default: 1 }) marks: number;
  // Number of ruled answer lines to print under this question on the exam
  // paper PDF - null/unset falls back to a sensible default computed from
  // type/marks (see AssessmentService.defaultAnswerLines) rather than the
  // single hardcoded line every non-MCQ question used to get regardless
  // of how much space an 80-100 word composition actually needs.
  @Prop({ type: Number, default: null }) answerLines: number | null;
  @Prop({ type: [String], default: [] }) tags: string[];

  @Prop() addedBy: string;
  @Prop({ default: 0 }) usageCount: number;
  @Prop({ required: true, index: true }) schoolSlug: string;
}

export const QuestionSchema = SchemaFactory.createForClass(Question);
QuestionSchema.index({ schoolSlug: 1, subject: 1, grade: 1 });
QuestionSchema.index({ schoolSlug: 1, topic: 1, difficulty: 1 });

// ============================================================
// MARK ENTRY (Student marks per assessment per subject)
// ============================================================
export type MarkEntryDocument = MarkEntry & Document;

@Schema({ timestamps: true, collection: 'assessment_marks' })
export class MarkEntry {
  @Prop({ type: Types.ObjectId, ref: 'Assessment', required: true })
  assessmentId: Types.ObjectId;

  @Prop({ required: true }) assessmentTitle: string;

  @Prop({ type: Types.ObjectId, ref: 'Student', required: true })
  studentId: Types.ObjectId;

  @Prop({ required: true }) studentName: string;
  @Prop({ required: true }) rollNumber: string;
  @Prop({ required: true }) grade: string;
  @Prop() section: string;

  @Prop({ required: true }) subject: string;
  @Prop({ required: true }) totalMarks: number;
  @Prop() passingMarks: number;

  @Prop({ default: null }) obtainedMarks: number;
  @Prop({ default: false }) isAbsent: boolean;
  @Prop({ default: false }) isExempt: boolean;

  @Prop() percentage: number;
  @Prop() grade_result: string;    // A+, A, B+...
  @Prop() gpa: number;
  @Prop({ enum: ['pass','fail','absent','exempt'] }) result: string;

  @Prop() remarks: string;
  @Prop() enteredBy: string;
  @Prop() verifiedBy: string;
  @Prop({ default: false }) verified: boolean;

  // Provenance marker (additive): set only when the entry was written from
  // an online quiz attempt (upsertMarkEntryFromAttempt). Entries without it
  // were entered manually and are never overwritten by a quiz completion.
  @Prop({ type: Types.ObjectId, ref: 'QuizAttempt' }) quizAttemptId?: Types.ObjectId;

  @Prop({ required: true, index: true }) schoolSlug: string;
  @Prop({ required: true }) academicYear: string;
  // Set when this mark came from a data-migration import (see src/migration/).
  @Prop({ index: true, sparse: true }) importBatchId: string;
}

export const MarkEntrySchema = SchemaFactory.createForClass(MarkEntry);
MarkEntrySchema.index({ assessmentId: 1, studentId: 1, subject: 1 }, { unique: true });
MarkEntrySchema.index({ schoolSlug: 1, grade: 1, subject: 1 });
MarkEntrySchema.index({ studentId: 1, academicYear: 1 });

// ============================================================
// REPORT CARD (Aggregated per student per assessment)
// ============================================================
export type ReportCardDocument = ReportCard & Document;

@Schema({ _id: true })
class SubjectReport {
  @Prop() subject: string;
  @Prop() totalMarks: number;
  @Prop() obtainedMarks: number;
  @Prop() percentage: number;
  @Prop() grade: string;
  @Prop() gpa: number;
  @Prop() result: string;
  @Prop() remarks: string;
}
const SubjectReportSchema = SchemaFactory.createForClass(SubjectReport);

@Schema({ timestamps: true, collection: 'report_cards' })
export class ReportCard {
  @Prop({ type: Types.ObjectId, ref: 'Assessment', required: true })
  assessmentId: Types.ObjectId;

  @Prop({ required: true }) assessmentTitle: string;
  @Prop({ required: true }) assessmentType: string;

  @Prop({ type: Types.ObjectId, ref: 'Student', required: true })
  studentId: Types.ObjectId;

  @Prop({ required: true }) studentName: string;
  @Prop({ required: true }) rollNumber: string;
  @Prop({ required: true }) grade: string;
  @Prop() section: string;
  @Prop() academicYear: string;
  @Prop() term: string;

  @Prop({ type: [SubjectReportSchema], default: [] })
  subjects: SubjectReport[];

  // Aggregated
  @Prop() totalMaxMarks: number;
  @Prop() totalObtainedMarks: number;
  @Prop() overallPercentage: number;
  @Prop() overallGrade: string;
  @Prop() overallGPA: number;
  @Prop({ enum: ['pass', 'fail'] }) overallResult: string;
  @Prop() classPosition: number;
  @Prop() totalStudents: number;
  // Computed once alongside classPosition at generation time (plain average
  // of the class's overallPercentage) - gated behind Assessment Master
  // Settings' shareClassAverage flag before ever reaching a parent.
  @Prop() classAveragePercentage: number;

  // Teacher comments
  @Prop() classTeacherRemarks: string;
  @Prop() principalRemarks: string;

  @Prop({ default: false }) published: boolean;
  @Prop() publishedAt: Date;

  @Prop({ required: true, index: true }) schoolSlug: string;
}

export const ReportCardSchema = SchemaFactory.createForClass(ReportCard);
ReportCardSchema.index({ assessmentId: 1, studentId: 1 }, { unique: true });
ReportCardSchema.index({ schoolSlug: 1, grade: 1, academicYear: 1 });
