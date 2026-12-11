// ============================================================
// STUDENT SCHEMA — Student 360 Profile
// Eldermin ERP | NestJS + MongoDB
// ============================================================

import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type StudentDocument = Student & Document;

// ── Nested: Guardian ──────────────────────────────────────────
@Schema({ _id: false })
export class Guardian {
  @Prop({ required: true }) name: string;
  @Prop({ enum: ['father', 'mother', 'guardian'] }) relation: string;
  @Prop() cnic: string;
  @Prop() phone: string;
  @Prop() email: string;
  @Prop() occupation: string;
  @Prop() employer: string;
  @Prop() monthlyIncome: number;
  @Prop({ default: false }) isPrimary: boolean;
  @Prop({ default: true }) isEmergencyContact: boolean;
  // Set when this guardian was added by a data-migration import, so that
  // import can be undone (see src/migration/).
  @Prop() importBatchId: string;
}
export const GuardianSchema = SchemaFactory.createForClass(Guardian);

// ── Nested: Academic Record ───────────────────────────────────
@Schema({ _id: true })
export class AcademicRecord {
  @Prop({ required: true }) academicYear: string;
  @Prop({ required: true }) grade: string;
  @Prop() section: string;
  @Prop() rollNumber: string;
  @Prop() classTeacher: string;
  @Prop() finalResult: string; // Pass / Fail / Promoted
  @Prop() totalMarks: number;
  @Prop() obtainedMarks: number;
  @Prop() percentage: number;
  @Prop() grade_result: string; // A+, A, B etc
  @Prop() position: number;
  @Prop({ default: false }) promoted: boolean;
}
export const AcademicRecordSchema = SchemaFactory.createForClass(AcademicRecord);

// ── Nested: Document ──────────────────────────────────────────
@Schema({ _id: true })
export class StudentDocument_ {
  @Prop({ required: true }) name: string;
  @Prop() type: string;
  @Prop({ enum: ['pending', 'verified', 'expired'], default: 'pending' }) status: string;
  @Prop() fileUrl: string;
  @Prop({ default: Date.now }) uploadedAt: Date;
  @Prop() verifiedBy: string;
  @Prop() expiryDate: Date;
}
export const StudentDocumentSchema = SchemaFactory.createForClass(StudentDocument_);

// ── Nested: Medical Info ──────────────────────────────────────
@Schema({ _id: false })
export class MedicalInfo {
  @Prop() bloodGroup: string;
  @Prop({ type: [String], default: [] }) allergies: string[];
  @Prop({ type: [String], default: [] }) medications: string[];
  @Prop({ type: [String], default: [] }) conditions: string[];
  @Prop() doctorName: string;
  @Prop() doctorPhone: string;
  @Prop() doctorClinic: string;
  @Prop() emergencyAction: string;
  @Prop() peRestrictions: string;
  @Prop() dietaryRestrictions: string;
  @Prop() insuranceProvider: string;
  @Prop() insurancePolicyNumber: string;
  @Prop() specialNeedsDetail: string;
}
export const MedicalInfoSchema = SchemaFactory.createForClass(MedicalInfo);

// ── Main: Student ─────────────────────────────────────────────
@Schema({ timestamps: true, collection: 'students' })
export class Student {
  // ── Identity ───────────────────────────────────────────────
  @Prop({ required: true, unique: true }) studentId: string; // STU-2025-XXXX
  @Prop({ required: true }) firstName: string;
  @Prop() middleName: string;
  @Prop({ required: true }) lastName: string;
  @Prop() preferredName: string; // nickname used day-to-day in class
  @Prop() arabicName: string;
  @Prop({ required: true }) dateOfBirth: Date;
  @Prop() dateOfBirthInWords: string; // e.g. "Fifteenth of March, Two Thousand and Ten" - common on Pakistani official documents (B-Form/NADRA)
  @Prop() placeOfBirth: string;
  @Prop({ enum: ['male', 'female'], required: true }) gender: string;
  @Prop({ default: 'Pakistani' }) nationality: string;
  @Prop() secondNationality: string;
  @Prop() religion: string;
  @Prop() motherTongue: string;
  @Prop() bForm: string;      // NADRA B-Form number
  @Prop() nationalId: string; // CNIC, for older students who have their own
  @Prop() passportNumber: string;
  @Prop() visaNo: string;
  @Prop() photo: string;      // URL
  // A permanent, school-wide register number - distinct from
  // currentRollNumber, which is scoped to the student's current
  // grade/section and can change every year.
  @Prop() grNo: string;
  @Prop() rfid: string; // RFID card number, used for attendance/access systems

  // ── Contact ────────────────────────────────────────────────
  @Prop() address: string;
  @Prop() town: string;     // neighborhood/area within the city, e.g. North Nazimabad, Gulberg
  @Prop() city: string;
  @Prop() province: string;
  @Prop() country: string;
  @Prop() postalCode: string;
  @Prop() personalEmail: string;
  @Prop() personalPhone: string; // for older students
  @Prop() whatsApp: string;
  @Prop() altPhone: string;

  // ── Permanent Address ──────────────────────────────────────
  // Distinct from the current address above - a family's permanent/
  // hometown address can genuinely differ from where they currently
  // live, common enough on Pakistani school forms to need its own set
  // rather than reusing the current address fields for both.
  @Prop() permanentAddress: string;
  @Prop() permanentCity: string;
  @Prop() permanentProvince: string;
  @Prop() permanentCountry: string;
  @Prop() permanentPostalCode: string;

  // ── Guardians ──────────────────────────────────────────────
  @Prop({ type: [GuardianSchema], default: [] })
  guardians: Guardian[];

  // ── Medical ────────────────────────────────────────────────
  @Prop({ type: MedicalInfoSchema, default: {} })
  medical: MedicalInfo;

  // ── Current Enrollment ─────────────────────────────────────
  @Prop({ required: true }) currentGrade: string;
  @Prop() currentSection: string;
  @Prop() currentRollNumber: string;
  @Prop() currentAcademicYear: string;
  @Prop() classTeacherId: string;
  @Prop() classTeacher: string;
  @Prop() houseGroup: string;   // e.g. Red, Blue, Green, Yellow

  // ── Admission Info ─────────────────────────────────────────
  @Prop() admissionDate: Date;
  @Prop() admissionNumber: string;
  @Prop() reAdmissionDate: Date; // for a student who left and later re-enrolled - distinct from the original admissionDate
  @Prop({ type: Types.ObjectId, ref: 'Enrollment' }) enrollmentId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, ref: 'Applicant' }) applicantId: Types.ObjectId;
  @Prop() previousSchool: string;
  @Prop() previousSchoolCity: string;
  @Prop() previousGrade: string;
  @Prop() transferCertNo: string;
  @Prop() tcDate: Date;

  // ── Emergency Contact ────────────────────────────────────────
  // Distinct from medical.emergencyAction (which is medical procedure
  // instructions) - this is a real person to actually call.
  @Prop() emergencyContactName: string;
  @Prop() emergencyContactRelation: string;
  @Prop() emergencyContactPhone: string;

  // ── Tutor Information ─────────────────────────────────────────
  @Prop() tutorName: string;
  @Prop() tutorPhone: string;

  // ── Academic History ───────────────────────────────────────
  @Prop({ type: [AcademicRecordSchema], default: [] })
  academicHistory: AcademicRecord[];

  // ── Documents ──────────────────────────────────────────────
  @Prop({ type: [StudentDocumentSchema], default: [] })
  documents: StudentDocument_[];

  // ── Flags ──────────────────────────────────────────────────
  @Prop({ default: false }) siblingInSchool: boolean;
  @Prop({ type: [String], default: [] }) siblingIds: string[];
  @Prop() siblingName: string;
  @Prop() siblingAdmissionNo: string;
  @Prop() siblingGrade: string;
  @Prop({ default: false }) specialNeeds: boolean;
  @Prop({ default: false }) isGifted: boolean;
  @Prop({ default: false }) isESL: boolean; // English as a Second Language
  @Prop({ default: false }) isSiblingOfStaff: boolean;
  @Prop({ default: false }) scholarshipHolder: boolean;
  @Prop() scholarshipDetail: string;
  @Prop({ default: false }) transportRequired: boolean;
  @Prop() transportRoute: string;
  @Prop() transportStop: string;
  @Prop({ default: false }) hostelResident: boolean;
  @Prop() hostelRoom: string; // room preference, e.g. "Single, Ground Floor"
  @Prop({ default: false }) cafeteriaSubscribed: boolean;

  // ── Physical ───────────────────────────────────────────────
  @Prop() heightCm: number;
  @Prop() weightKg: number;
  @Prop() lastMeasuredOn: Date;

  // ── Custom Fields ──────────────────────────────────────────
  // School-defined fields (see EnrollmentField / "Manage Enrollment
  // Fields"), keyed by fieldKey. Collected in the Enrollment Wizard's
  // Step 7 (Services) but never reached the student record until now.
  @Prop({ type: Object, default: {} }) customFields: Record<string, any>;

  // ── Status ─────────────────────────────────────────────────
  // 'academic_gap': a real enrollment status, not the same as 'on_leave'
  // (which is a short suspension). For a student taking an extended
  // academic-year break - most commonly to complete Hifz - while staying
  // enrolled at the school. Excluded from active-classroom rosters and
  // dashboards the same way every other non-'active' status already is
  // (see the 'status: active' filters throughout students.service.ts),
  // but the full record - guardians, history, everything - stays intact
  // for when the school re-assigns them a class/section and fee
  // structure on resuming.
  @Prop({
    enum: ['active', 'inactive', 'graduated', 'transferred', 'expelled', 'on_leave', 'academic_gap'],
    default: 'active',
  })
  status: string;

  @Prop() leftDate: Date;
  @Prop() leftReason: string;
  @Prop() transferCertificateIssued: boolean;

  // ── Family Linking ──────────────────────────────────────────
  @Prop({ type: Types.ObjectId, ref: 'Family' }) familyId: Types.ObjectId;
  @Prop() familyCode: string; // denormalized for fast list display

  // ── Multi-tenancy ──────────────────────────────────────────
  @Prop({ required: true, index: true }) schoolSlug: string;
  @Prop() campusId: string;

  // ── Programme type ──────────────────────────────────────────
  // Distinguishes Early Years children from K-12 students on the SAME
  // collection - deliberately not a separate "Child" entity, since that
  // would fragment guardian/fee/attendance/document data exactly the way
  // the old Syllabus system was split into two disconnected collections
  // (a mistake this platform already made and fixed once this year).
  @Prop({ enum: ['k12', 'early-years'], default: 'k12' }) programType: string;
}

export const StudentSchema = SchemaFactory.createForClass(Student);

// Indexes
StudentSchema.index({ schoolSlug: 1, currentGrade: 1 });
StudentSchema.index({ schoolSlug: 1, status: 1 });
StudentSchema.index({ schoolSlug: 1, currentAcademicYear: 1 });
StudentSchema.index({ studentId: 1 }, { unique: true });
StudentSchema.index({
  firstName: 'text', lastName: 'text', studentId: 'text',
});

// Auto-generate studentId
StudentSchema.pre('validate', async function () {
  if (this.isNew && !this.studentId) {
    const year = new Date().getFullYear();
    const random = Math.floor(1000 + Math.random() * 9000);
    this.studentId = `STU-${year}-${random}`;
  }
});
