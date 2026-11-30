import { sameGrade, sameSection } from '../common/utils/class-match.util';

export interface GradeLite {
  _id: any;
  name: string;
  displayOrder?: number;
  campusId?: string | null;
  sections?: { name: string; isActive?: boolean }[];
}

/**
 * Rank for a class name when the school never set displayOrder:
 * early-years names first, then "Grade/Class N" by number, then O/A levels.
 * Returns null for a name it can't place.
 */
export function inferredRank(name: string): number | null {
  const n = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!n) return null;
  if (/\b(play ?group|pg|toddler)\b/.test(n)) return 1;
  if (/\bpre ?nursery\b/.test(n)) return 2;
  if (/\bnursery\b/.test(n)) return 3;
  if (/\b(kg ?1|k ?1|kindergarten ?1|junior kg|jr kg|lkg|prep ?1)\b/.test(n)) return 4;
  if (/\b(kg ?2|k ?2|kindergarten ?2|senior kg|sr kg|ukg|prep ?2)\b/.test(n)) return 5;
  if (/\b(kg|kindergarten|prep|reception)\b/.test(n)) return 4.5;
  const num = n.match(/\b(?:grade|class|year|std|standard|level)?\s*(\d{1,2})\b/);
  if (num) return 10 + Number(num[1]);
  if (/\bo ?level/.test(n)) return 30;
  if (/\bas ?level|a ?level ?1|a1\b/.test(n)) return 31;
  if (/\ba ?level/.test(n)) return 32;
  return null;
}

/**
 * Classes in promotion order: displayOrder when the school set it (the
 * default class setup does), otherwise inferred from the name. Classes
 * that can't be placed keep their relative order at the end.
 */
export function orderGrades<T extends GradeLite>(grades: T[]): T[] {
  const keyed = grades.map((g, i) => ({
    g, i,
    k: typeof g.displayOrder === 'number' && isFinite(g.displayOrder) ? g.displayOrder : null,
    r: inferredRank(g.name),
  }));
  const allOrdered = keyed.every((x) => x.k !== null);
  return keyed.sort((a, b) => {
    if (allOrdered) return (a.k! - b.k!) || a.i - b.i;
    const ra = a.r ?? Infinity, rb = b.r ?? Infinity;
    if (ra !== rb) return ra - rb;
    return a.i - b.i;
  }).map((x) => x.g);
}

/** The classes a student on `campusId` can move into: that campus's, plus school-wide ones. */
export function gradesForCampus<T extends GradeLite>(ordered: T[], campusId?: string | null): T[] {
  const c = campusId ? String(campusId) : '';
  return ordered.filter((g) => !g.campusId || !c || String(g.campusId) === c);
}

export interface Suggestion {
  /** Next class, or null when this is the top class (→ graduate). */
  toGrade: string | null;
  toSection: string;
  /** The student's class isn't in Classes & Sections, so no next class could be worked out. */
  unknownGrade: boolean;
}

/** Next class for a class, keeping the same section name where the next class has it. */
export function suggestNext(ordered: GradeLite[], grade: string, section: string, campusId?: string | null): Suggestion {
  const list = gradesForCampus(ordered, campusId);
  const idx = list.findIndex((g) => sameGrade(g.name, grade));
  if (idx < 0) return { toGrade: null, toSection: section || '', unknownGrade: true };
  const next = list[idx + 1];
  if (!next) return { toGrade: null, toSection: '', unknownGrade: false };
  const secs = (next.sections || []).filter((s) => s.isActive !== false).map((s) => s.name);
  const same = secs.find((s) => sameSection(s, section));
  return { toGrade: next.name, toSection: same ?? (secs.length === 1 ? secs[0] : section && !secs.length ? section : secs[0] ?? ''), unknownGrade: false };
}

/** Natural name order for roll numbers ("Ali" before "ali raza"; "Student 2" before "Student 10"). */
export function byName(a: { firstName?: string; lastName?: string }, b: { firstName?: string; lastName?: string }) {
  const full = (s: any) => `${s.firstName || ''} ${s.lastName || ''}`.trim();
  return full(a).localeCompare(full(b), 'en', { sensitivity: 'base', numeric: true });
}
