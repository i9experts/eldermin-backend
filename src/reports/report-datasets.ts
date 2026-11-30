import { UserRole } from '../auth/roles.enum';

// The report builder's catalogue: every dataset and field a user can put
// in a custom report. Requests are only ever translated from these
// definitions (see report-query.ts) - a field or dataset that isn't
// listed here simply can't be queried, whatever the request says.

export type FieldType = 'string' | 'enum' | 'number' | 'money' | 'date' | 'boolean';

export interface FieldDef {
  key: string;
  label: string;
  type: FieldType;
  /** Mongo path(s). Several paths = shown joined with a space (e.g. first + last name). */
  path: string | string[];
  options?: { value: string; label: string }[];
  /** Offer the dataset's distinct stored values as filter choices. */
  distinct?: boolean;
  /** Show campus name for an id. */
  lookup?: 'campus';
  /** A guardian field: shows the primary (else first) guardian's value. */
  guardian?: 'name' | 'phone' | 'relation';
  /** Boolean meaning "this path is set" rather than a stored true/false. */
  presence?: boolean;
  /** Only these roles may see or filter on this field. */
  roles?: UserRole[];
  /** In the default column set for a new report. */
  default?: boolean;
  /** Excluded from group-by (free text, arrays, multi-path). */
  noGroup?: boolean;
}

export interface DatasetDef {
  key: string;
  label: string;
  description: string;
  model: string;
  roles: UserRole[];
  /** Tenant key: most collections use schoolSlug; staff uses tenantId. */
  tenant: 'schoolSlug' | 'tenantId';
  /** Extra always-on filter (e.g. exclude deleted invoices). */
  base?: Record<string, any>;
  /** How campus-level users are restricted: a campus id on the record, or via the student it belongs to. */
  campus: { path: string; objectId?: boolean } | { viaStudent: string };
  fields: FieldDef[];
  defaultSort: { field: string; dir: 'asc' | 'desc' };
}

const LEADERSHIP = [UserRole.SUPER_ADMIN, UserRole.INSTITUTION_OWNER, UserRole.PRINCIPAL, UserRole.VICE_PRINCIPAL, UserRole.ADMIN, UserRole.ACADEMIC_COORDINATOR];
const FINANCE = [UserRole.SUPER_ADMIN, UserRole.INSTITUTION_OWNER, UserRole.PRINCIPAL, UserRole.ADMIN, UserRole.FINANCE_MANAGER];
const HR = [UserRole.SUPER_ADMIN, UserRole.INSTITUTION_OWNER, UserRole.PRINCIPAL, UserRole.ADMIN, UserRole.HR_MANAGER];
export const REPORT_BUILDER_ROLES = [...new Set([...LEADERSHIP, ...FINANCE, ...HR])];

const opts = (...vals: string[]) => vals.map((v) => ({ value: v, label: v.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) }));

export const DATASETS: DatasetDef[] = [
  {
    key: 'students', label: 'Students', description: 'Every student record: class, contact, guardian, admission details.',
    model: 'Student', roles: [...LEADERSHIP, UserRole.FINANCE_MANAGER], tenant: 'schoolSlug', campus: { path: 'campusId' },
    defaultSort: { field: 'grade', dir: 'asc' },
    fields: [
      { key: 'grNo', label: 'GR No.', type: 'string', path: 'grNo', default: true, noGroup: true },
      { key: 'admissionNumber', label: 'Admission No.', type: 'string', path: 'admissionNumber', noGroup: true },
      { key: 'studentId', label: 'Student ID', type: 'string', path: 'studentId', noGroup: true },
      { key: 'name', label: 'Name', type: 'string', path: ['firstName', 'lastName'], default: true },
      { key: 'grade', label: 'Class', type: 'string', path: 'currentGrade', distinct: true, default: true },
      { key: 'section', label: 'Section', type: 'string', path: 'currentSection', distinct: true, default: true },
      { key: 'rollNumber', label: 'Roll No.', type: 'string', path: 'currentRollNumber', noGroup: true },
      { key: 'campus', label: 'Campus', type: 'string', path: 'campusId', lookup: 'campus' },
      { key: 'gender', label: 'Gender', type: 'enum', path: 'gender', options: opts('male', 'female'), default: true },
      { key: 'status', label: 'Status', type: 'enum', path: 'status', options: opts('active', 'inactive', 'graduated', 'transferred', 'expelled', 'on_leave', 'academic_gap'), default: true },
      { key: 'dateOfBirth', label: 'Date of Birth', type: 'date', path: 'dateOfBirth' },
      { key: 'admissionDate', label: 'Admission Date', type: 'date', path: 'admissionDate' },
      { key: 'academicYear', label: 'Academic Year', type: 'string', path: 'currentAcademicYear', distinct: true },
      { key: 'guardianName', label: 'Guardian', type: 'string', path: 'guardians.name', guardian: 'name', default: true },
      { key: 'guardianRelation', label: 'Guardian Relation', type: 'string', path: 'guardians.relation', guardian: 'relation' },
      { key: 'guardianPhone', label: 'Guardian Phone', type: 'string', path: 'guardians.phone', guardian: 'phone', default: true },
      { key: 'city', label: 'City', type: 'string', path: 'city', distinct: true },
      { key: 'town', label: 'Area', type: 'string', path: 'town', distinct: true },
      { key: 'address', label: 'Address', type: 'string', path: 'address', noGroup: true },
      { key: 'religion', label: 'Religion', type: 'string', path: 'religion', distinct: true },
      { key: 'nationality', label: 'Nationality', type: 'string', path: 'nationality', distinct: true },
      { key: 'bForm', label: 'B-Form No.', type: 'string', path: 'bForm', noGroup: true },
      { key: 'house', label: 'House', type: 'string', path: 'houseGroup', distinct: true },
      { key: 'previousSchool', label: 'Previous School', type: 'string', path: 'previousSchool' },
      { key: 'transportRequired', label: 'Uses Transport', type: 'boolean', path: 'transportRequired' },
      { key: 'hostelResident', label: 'Hostel Resident', type: 'boolean', path: 'hostelResident' },
      { key: 'scholarshipHolder', label: 'Scholarship', type: 'boolean', path: 'scholarshipHolder' },
      { key: 'specialNeeds', label: 'Special Needs', type: 'boolean', path: 'specialNeeds' },
      { key: 'siblingInSchool', label: 'Sibling in School', type: 'boolean', path: 'siblingInSchool' },
    ],
  },
  {
    key: 'staff', label: 'Staff', description: 'Teachers and staff: designation, department, joining, contact.',
    model: 'Staff', roles: HR, tenant: 'tenantId', campus: { path: 'campusId', objectId: true },
    defaultSort: { field: 'name', dir: 'asc' },
    fields: [
      { key: 'employeeId', label: 'Employee ID', type: 'string', path: 'employeeId', default: true, noGroup: true },
      { key: 'name', label: 'Name', type: 'string', path: ['firstName', 'lastName'], default: true },
      { key: 'designation', label: 'Designation', type: 'string', path: 'designation', distinct: true, default: true },
      { key: 'department', label: 'Department', type: 'string', path: 'department', distinct: true, default: true },
      { key: 'campus', label: 'Campus', type: 'string', path: 'campusId', lookup: 'campus' },
      { key: 'gender', label: 'Gender', type: 'enum', path: 'gender', options: opts('male', 'female', 'other') },
      { key: 'status', label: 'Status', type: 'enum', path: 'status', options: opts('active', 'on_leave', 'resigned', 'terminated', 'probation', 'suspended'), default: true },
      { key: 'employmentType', label: 'Employment Type', type: 'enum', path: 'employmentType', options: opts('full_time', 'part_time', 'contract', 'visiting', 'intern', 'substitute', 'volunteer') },
      { key: 'phone', label: 'Phone', type: 'string', path: 'phone', default: true, noGroup: true },
      { key: 'email', label: 'Email', type: 'string', path: 'email', noGroup: true },
      { key: 'dateOfJoining', label: 'Joining Date', type: 'date', path: 'dateOfJoining', default: true },
      { key: 'dateOfBirth', label: 'Date of Birth', type: 'date', path: 'dateOfBirth' },
      { key: 'fatherName', label: "Father's Name", type: 'string', path: 'fatherName', noGroup: true },
      { key: 'cnic', label: 'CNIC', type: 'string', path: 'identityDocs.nationalId.no', noGroup: true },
      { key: 'salary', label: 'Salary', type: 'money', path: 'salary', roles: [UserRole.SUPER_ADMIN, UserRole.INSTITUTION_OWNER, UserRole.ADMIN, UserRole.HR_MANAGER] },
      { key: 'hasLogin', label: 'Has Login', type: 'boolean', path: 'userId', presence: true },
    ],
  },
  {
    key: 'fee_invoices', label: 'Fee Challans', description: 'Fee challans/invoices: billed, paid and outstanding per student and month.',
    model: 'Invoice', roles: FINANCE, tenant: 'schoolSlug', base: { isDeleted: { $ne: true } }, campus: { path: 'campusId', objectId: true },
    defaultSort: { field: 'month', dir: 'desc' },
    fields: [
      { key: 'invoiceNumber', label: 'Challan No.', type: 'string', path: 'invoiceNumber', default: true, noGroup: true },
      { key: 'studentName', label: 'Student', type: 'string', path: 'studentName', default: true },
      { key: 'grade', label: 'Class', type: 'string', path: 'grade', distinct: true, default: true },
      { key: 'section', label: 'Section', type: 'string', path: 'section', distinct: true },
      { key: 'campus', label: 'Campus', type: 'string', path: 'campus', distinct: true },
      { key: 'month', label: 'Month', type: 'string', path: 'month', distinct: true, default: true },
      { key: 'academicYear', label: 'Academic Year', type: 'string', path: 'academicYear', distinct: true },
      { key: 'type', label: 'Type', type: 'enum', path: 'type', options: opts('fee', 'admission', 'transport', 'hostel', 'library', 'other') },
      { key: 'status', label: 'Status', type: 'enum', path: 'status', options: opts('draft', 'sent', 'paid', 'partial', 'overdue', 'cancelled', 'waived', 'hold'), default: true },
      { key: 'totalAmount', label: 'Billed', type: 'money', path: 'totalAmount', default: true },
      { key: 'totalDiscount', label: 'Discount', type: 'money', path: 'totalDiscount' },
      { key: 'paidAmount', label: 'Paid', type: 'money', path: 'paidAmount', default: true },
      { key: 'balanceDue', label: 'Balance', type: 'money', path: 'balanceDue', default: true },
      { key: 'lateFine', label: 'Late Fine', type: 'money', path: 'lateFine' },
      { key: 'dueDate', label: 'Due Date', type: 'date', path: 'dueDate' },
      { key: 'createdAt', label: 'Issued On', type: 'date', path: 'createdAt' },
      { key: 'carriedForward', label: 'Carried to Later Challan', type: 'boolean', path: 'rolledForwardInto', presence: true },
    ],
  },
  {
    key: 'fee_payments', label: 'Fee Payments', description: 'Every fee receipt: amount, method, date and who collected it.',
    model: 'Payment', roles: FINANCE, tenant: 'schoolSlug', campus: { viaStudent: 'studentId' },
    defaultSort: { field: 'paymentDate', dir: 'desc' },
    fields: [
      { key: 'receiptNumber', label: 'Receipt No.', type: 'string', path: 'receiptNumber', default: true, noGroup: true },
      { key: 'paymentDate', label: 'Date', type: 'date', path: 'paymentDate', default: true },
      { key: 'studentName', label: 'Student', type: 'string', path: 'studentName', default: true },
      { key: 'invoiceNumber', label: 'Challan No.', type: 'string', path: 'invoiceNumber', noGroup: true },
      { key: 'amount', label: 'Amount', type: 'money', path: 'amount', default: true },
      { key: 'paymentMethod', label: 'Method', type: 'enum', path: 'paymentMethod', options: opts('cash', 'bank_transfer', 'cheque', 'online', 'card', 'mobile_wallet'), default: true },
      { key: 'collectedBy', label: 'Collected By', type: 'string', path: 'collectedBy', distinct: true, default: true },
      { key: 'bankAccountName', label: 'Bank Account', type: 'string', path: 'bankAccountName', distinct: true },
      { key: 'transactionId', label: 'Transaction / Ref', type: 'string', path: 'transactionId', noGroup: true },
      { key: 'chequeNumber', label: 'Cheque No.', type: 'string', path: 'chequeNumber', noGroup: true },
      { key: 'isRefunded', label: 'Refunded', type: 'boolean', path: 'isRefunded' },
    ],
  },
  {
    key: 'attendance', label: 'Student Attendance', description: 'Daily (or subject-wise) attendance marks per student.',
    model: 'StudentAttendance', roles: LEADERSHIP, tenant: 'schoolSlug', campus: { viaStudent: 'studentId' },
    defaultSort: { field: 'date', dir: 'desc' },
    fields: [
      { key: 'date', label: 'Date', type: 'date', path: 'date', default: true },
      { key: 'studentName', label: 'Student', type: 'string', path: 'studentName', default: true },
      { key: 'grade', label: 'Class', type: 'string', path: 'grade', distinct: true, default: true },
      { key: 'section', label: 'Section', type: 'string', path: 'section', distinct: true, default: true },
      { key: 'status', label: 'Status', type: 'enum', path: 'status', options: opts('present', 'absent', 'late', 'excused', 'half_day', 'half_day_am', 'half_day_pm', 'on_leave', 'medical'), default: true },
      { key: 'subject', label: 'Subject', type: 'string', path: 'subject', distinct: true },
      { key: 'checkInTime', label: 'Check-in', type: 'string', path: 'checkInTime', noGroup: true },
      { key: 'markedBy', label: 'Marked By', type: 'string', path: 'markedBy', distinct: true },
      { key: 'remarks', label: 'Remarks', type: 'string', path: 'remarks', noGroup: true },
      { key: 'academicYear', label: 'Academic Year', type: 'string', path: 'academicYear', distinct: true },
    ],
  },
  {
    key: 'marks', label: 'Exam Marks', description: 'Marks per student, exam and subject, with grade and result.',
    model: 'MarkEntry', roles: LEADERSHIP, tenant: 'schoolSlug', campus: { viaStudent: 'studentId' },
    defaultSort: { field: 'studentName', dir: 'asc' },
    fields: [
      { key: 'assessmentTitle', label: 'Exam', type: 'string', path: 'assessmentTitle', distinct: true, default: true },
      { key: 'studentName', label: 'Student', type: 'string', path: 'studentName', default: true },
      { key: 'rollNumber', label: 'Roll No.', type: 'string', path: 'rollNumber', noGroup: true },
      { key: 'grade', label: 'Class', type: 'string', path: 'grade', distinct: true, default: true },
      { key: 'section', label: 'Section', type: 'string', path: 'section', distinct: true },
      { key: 'subject', label: 'Subject', type: 'string', path: 'subject', distinct: true, default: true },
      { key: 'obtainedMarks', label: 'Marks', type: 'number', path: 'obtainedMarks', default: true },
      { key: 'totalMarks', label: 'Out Of', type: 'number', path: 'totalMarks', default: true },
      { key: 'percentage', label: 'Percentage', type: 'number', path: 'percentage' },
      { key: 'gradeResult', label: 'Grade', type: 'string', path: 'grade_result', distinct: true, default: true },
      { key: 'result', label: 'Result', type: 'enum', path: 'result', options: opts('pass', 'fail', 'absent', 'exempt') },
      { key: 'isAbsent', label: 'Absent', type: 'boolean', path: 'isAbsent' },
      { key: 'verified', label: 'Verified', type: 'boolean', path: 'verified' },
      { key: 'academicYear', label: 'Academic Year', type: 'string', path: 'academicYear', distinct: true },
    ],
  },
  {
    key: 'admissions', label: 'Admission Applications', description: 'Applicants: class applied for, stage, status and decision.',
    model: 'Applicant', roles: LEADERSHIP, tenant: 'schoolSlug', campus: { path: 'campusId' },
    defaultSort: { field: 'createdAt', dir: 'desc' },
    fields: [
      { key: 'applicationNumber', label: 'Application No.', type: 'string', path: 'applicationNumber', default: true, noGroup: true },
      { key: 'name', label: 'Name', type: 'string', path: ['firstName', 'lastName'], default: true },
      { key: 'gradeApplied', label: 'Class Applied', type: 'string', path: 'gradeApplied', distinct: true, default: true },
      { key: 'gender', label: 'Gender', type: 'enum', path: 'gender', options: opts('male', 'female') },
      { key: 'status', label: 'Status', type: 'enum', path: 'status', options: opts('draft', 'submitted', 'under_review', 'shortlisted', 'waitlisted', 'accepted', 'rejected', 'withdrawn'), default: true },
      { key: 'stage', label: 'Stage', type: 'enum', path: 'stage', options: opts('application', 'document_review', 'entrance_test', 'interview', 'decision', 'enrollment'), default: true },
      { key: 'fatherName', label: "Father's Name", type: 'string', path: 'fatherName', noGroup: true },
      { key: 'guardianPhone', label: 'Phone', type: 'string', path: 'guardianPhone', default: true, noGroup: true },
      { key: 'city', label: 'City', type: 'string', path: 'city', distinct: true },
      { key: 'previousSchool', label: 'Previous School', type: 'string', path: 'previousSchool' },
      { key: 'createdAt', label: 'Applied On', type: 'date', path: 'createdAt', default: true },
      { key: 'decisionDate', label: 'Decision Date', type: 'date', path: 'decisionDate' },
      { key: 'academicYear', label: 'Academic Year', type: 'string', path: 'academicYear', distinct: true },
    ],
  },
];

export const datasetByKey = (key: string) => DATASETS.find((d) => d.key === key);

const roleOk = (allowed: UserRole[] | undefined, role?: string) => !allowed || allowed.includes(role as UserRole);

/** The datasets (and, within each, the fields) a role may use. */
export function visibleDatasets(role?: string) {
  return DATASETS.filter((d) => roleOk(d.roles, role)).map((d) => ({
    ...d, fields: d.fields.filter((f) => roleOk(f.roles, role)),
  }));
}

export function fieldVisible(f: FieldDef, role?: string) {
  return roleOk(f.roles, role);
}
