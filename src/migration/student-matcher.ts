import { identifierKey, namesRoughlyMatch } from './migration-parse.util';

export interface MatchedStudent {
  _id: any;
  name: string;
  grade: string;
  section?: string;
  campusId?: any;
  status?: string;
}

export type MatchResult =
  | { ok: true; student: MatchedStudent; warning?: string }
  | { ok: false; error: string };

/**
 * Finds the student a migration row refers to by any human-facing number
 * a previous system would have used: GR No., admission number, or
 * Eldermin's own student ID. None of these is guaranteed unique per
 * school, so a value that points at two different students is reported
 * as ambiguous instead of silently picking one.
 */
export class StudentMatcher {
  private byKey = new Map<string, MatchedStudent[]>();

  constructor(students: any[]) {
    for (const s of students) {
      const m: MatchedStudent = {
        _id: s._id,
        name: `${s.firstName || ''} ${s.lastName || ''}`.trim() || 'Unnamed student',
        grade: s.currentGrade || '',
        section: s.currentSection || '',
        campusId: s.campusId,
        status: s.status,
      };
      const keys = new Set([s.grNo, s.admissionNumber, s.studentId].map(identifierKey).filter(Boolean));
      for (const k of keys) {
        const list = this.byKey.get(k) ?? [];
        if (!list.some((x) => String(x._id) === String(m._id))) list.push(m);
        this.byKey.set(k, list);
      }
    }
  }

  match(identifier: any, rowName?: any): MatchResult {
    const key = identifierKey(identifier);
    if (!key) return { ok: false, error: 'Student GR / admission number is blank' };
    const found = this.byKey.get(key) ?? [];
    if (found.length === 0) return { ok: false, error: `No student with GR / admission number "${String(identifier).trim()}"` };
    if (found.length > 1) {
      // Several students share the number - a name in the row can settle it.
      const byName = rowName ? found.filter((s) => namesRoughlyMatch(rowName, s.name)) : [];
      if (byName.length === 1) return { ok: true, student: byName[0] };
      return { ok: false, error: `"${String(identifier).trim()}" matches ${found.length} students (${found.map((s) => s.name).join(', ')}). Fix the duplicate number in Student 360 first.` };
    }
    const student = found[0];
    if (rowName && !namesRoughlyMatch(rowName, student.name)) {
      return { ok: true, student, warning: `Name "${String(rowName).trim()}" doesn't look like ${student.name}. Check this is the right student.` };
    }
    return { ok: true, student };
  }
}
