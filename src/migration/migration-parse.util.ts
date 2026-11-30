// Value parsers for spreadsheet rows coming from another system (Fedena,
// a school's own Excel sheets). Everything arrives as text typed by
// people, so each parser accepts the common real-world spellings and
// returns null when a value can't be read rather than guessing.

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const clean = (v: any) => (v === null || v === undefined ? '' : String(v)).trim();

/** "3,500", "Rs. 3500", "PKR 3,500.50", "3500/-" → number. Negative/blank/non-numeric → null. */
export function parseAmount(raw: any): number | null {
  if (typeof raw === 'number') return isFinite(raw) && raw >= 0 ? Math.round(raw * 100) / 100 : null;
  let s = clean(raw).toLowerCase();
  if (!s) return null;
  s = s.replace(/^(rs\.?|pkr|inr|\$)\s*/, '').replace(/\/-$/, '').replace(/,/g, '').replace(/\s/g, '');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(Number(s) * 100) / 100;
}

function excelSerialToDate(n: number): Date | null {
  if (n > 20000 && n < 80000) return new Date(Date.UTC(1899, 11, 30) + Math.round(n) * 86400000);
  return null;
}

/** Day-first dates ("31/10/2026", "31-10-26"), ISO ("2026-10-31"), "31 Oct 2026", Excel serials. */
export function parseDate(raw: any): Date | null {
  if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
  if (typeof raw === 'number') return excelSerialToDate(raw);
  const s = clean(raw);
  if (!s) return null;
  if (/^\d{5}(\.\d+)?$/.test(s)) return excelSerialToDate(Number(s));
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/);
  if (m) return validUtc(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return validUtc(y, +m[2], +m[1]);
  }
  m = s.match(/^(\d{1,2})[\s-]+([a-z]+)[\s,-]+(\d{2}|\d{4})$/i);
  if (m && MONTHS[m[2].toLowerCase()]) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return validUtc(y, MONTHS[m[2].toLowerCase()], +m[1]);
  }
  return null;
}

function validUtc(y: number, mo: number, d: number): Date | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || y < 1990 || y > 2100) return null;
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCMonth() === mo - 1 ? date : null;
}

/** Billing month as 'YYYY-MM' from "2026-03", "03/2026", "Mar 2026", "March-26", a full date, or an Excel serial. */
export function parseMonth(raw: any): string | null {
  const fmt = (y: number, mo: number) => (mo >= 1 && mo <= 12 && y >= 1990 && y <= 2100 ? `${y}-${String(mo).padStart(2, '0')}` : null);
  if (raw instanceof Date || typeof raw === 'number') {
    const d = parseDate(raw);
    return d ? fmt(d.getUTCFullYear(), d.getUTCMonth() + 1) : null;
  }
  const s = clean(raw);
  if (!s) return null;
  let m = s.match(/^(\d{4})[-/.](\d{1,2})$/);
  if (m) return fmt(+m[1], +m[2]);
  m = s.match(/^(\d{1,2})[-/.](\d{4})$/);
  if (m) return fmt(+m[2], +m[1]);
  m = s.match(/^([a-z]+)[\s,.'-]*(\d{2}|\d{4})$/i);
  if (m && MONTHS[m[1].toLowerCase()]) return fmt(m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]), MONTHS[m[1].toLowerCase()]);
  m = s.match(/^(\d{4})[\s-]+([a-z]+)$/i);
  if (m && MONTHS[m[2].toLowerCase()]) return fmt(+m[1], MONTHS[m[2].toLowerCase()]);
  const d = parseDate(s);
  return d ? fmt(d.getUTCFullYear(), d.getUTCMonth() + 1) : null;
}

export type PaymentMethod = 'cash' | 'bank_transfer' | 'cheque' | 'online' | 'card' | 'mobile_wallet';

/** Free-text payment method → Payment.paymentMethod. Blank → cash; unknown → null. */
export function parsePaymentMethod(raw: any): PaymentMethod | null {
  const s = clean(raw).toLowerCase();
  if (!s || s === 'cash' || s === 'counter') return 'cash';
  if (/cheque|check|chq/.test(s)) return 'cheque';
  if (/jazz|easypaisa|easy paisa|wallet|sadapay|nayapay|upaisa/.test(s)) return 'mobile_wallet';
  if (/card|visa|master|debit|credit/.test(s)) return 'card';
  if (/online|1link|ibft|raast|internet|app|web/.test(s)) return 'online';
  if (/bank|transfer|deposit|challan|bt|ft/.test(s)) return 'bank_transfer';
  return null;
}

/** Normalised key for matching student identifiers: case/space/leading-zero insensitive ("GR-0012" ≈ "gr 12"). */
export function identifierKey(raw: any): string {
  return clean(raw).toLowerCase().replace(/[\s_\-./#]+/g, '').replace(/(^|[a-z])0+(?=\d)/g, '$1');
}

/** Loose name comparison for a "does this row's name match the student we found" sanity warning. */
export function namesRoughlyMatch(a: any, b: any): boolean {
  const norm = (v: any) => clean(v).toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !['muhammad', 'mohammad', 'mohammed', 'muhammed', 'syed', 'bin', 'binte', 'bint'].includes(w));
  const wa = norm(a), wb = new Set(norm(b));
  if (!wa.length || !wb.size) return true;
  return wa.some((w) => wb.has(w));
}
