// Transport and hostel charges for the monthly fee challan.
//
// A student's bus seat (StudentTransport) and hostel bed (HostelAllocation)
// each carry a monthlyFee, but until now nothing ever billed it - the
// amount sat on the allocation record and never reached an invoice, so a
// school had to add transport/hostel fees by hand on every challan.
// generateInvoices now adds one line per service from these allocations.

export interface CampusChargeLine {
  description: string;
  amount: number;
  discount: number;
  discountBreakdown: { label: string; amount: number }[];
  netAmount: number;
  feeStructureId: null;
  feeHead: 'transport' | 'hostel';
}

export const CAMPUS_FEE_HEADS = new Set(['transport', 'hostel']);

/** First and last instant of a 'YYYY-MM' billing month (local time, like the rest of generateInvoices). */
export function billingMonthRange(month: string): { start: Date; end: Date } | null {
  const [y, m] = String(month || '').split('-').map(Number);
  if (!y || !m || m < 1 || m > 12) return null;
  return { start: new Date(y, m - 1, 1, 0, 0, 0, 0), end: new Date(y, m, 0, 23, 59, 59, 999) };
}

const toDate = (v: any): Date | null => {
  if (!v) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
};

/** In force for at least one day of the month: started on/before its last day, not ended before its first. */
function overlaps(start: Date | null, end: Date | null, range: { start: Date; end: Date }) {
  if (start && start > range.end) return false;
  if (end && end < range.start) return false;
  return true;
}

/**
 * The one allocation per student that applies to the month. A student who
 * changed route (or room) mid-month has two overlapping allocations; the
 * later one wins so they are billed once, at the current rate.
 */
function latestPerStudent<T>(rows: T[], studentOf: (r: T) => string, startOf: (r: T) => Date | null) {
  const out = new Map<string, T>();
  for (const r of rows) {
    const key = studentOf(r);
    const prev = out.get(key);
    if (!prev || (startOf(r)?.getTime() ?? 0) >= (startOf(prev)?.getTime() ?? 0)) out.set(key, r);
  }
  return out;
}

const line = (feeHead: 'transport' | 'hostel', description: string, fee: number): CampusChargeLine => {
  const amount = Math.round(fee * 100) / 100;
  return { description, amount, discount: 0, discountBreakdown: [], netAmount: amount, feeStructureId: null, feeHead };
};

/**
 * Builds studentId → charge lines for one billing month from transport and
 * hostel allocations. Allocations with no fee (0 = waived) add no line.
 */
export function buildCampusCharges(
  month: string,
  transportAllocations: any[],
  hostelAllocations: any[],
): Map<string, CampusChargeLine[]> {
  const charges = new Map<string, CampusChargeLine[]>();
  const range = billingMonthRange(month);
  if (!range) return charges;
  const push = (studentId: string, l: CampusChargeLine) =>
    (charges.get(studentId) ?? charges.set(studentId, []).get(studentId)!).push(l);

  const transport = (transportAllocations || []).filter((a) =>
    // A deactivated allocation with no end date was removed without a
    // record of when - treat it as no longer in force.
    (a.isActive !== false || a.endDate) && overlaps(toDate(a.startDate), toDate(a.endDate), range));
  for (const [studentId, a] of latestPerStudent(transport, (a) => String(a.studentId), (a) => toDate(a.startDate))) {
    const fee = Number(a.monthlyFee) || 0;
    if (fee <= 0) continue;
    const service = a.serviceType === 'pickup_only' ? ' (pick-up only)' : a.serviceType === 'drop_only' ? ' (drop-off only)' : '';
    push(studentId, line('transport', `Transport Fee - ${a.routeName || 'School transport'}${service}`, fee));
  }

  const hostel = (hostelAllocations || []).filter((a) =>
    (a.status !== 'checked_out' || a.checkOutDate) && overlaps(toDate(a.checkInDate), toDate(a.checkOutDate), range));
  for (const [studentId, a] of latestPerStudent(hostel, (a) => String(a.studentId), (a) => toDate(a.checkInDate))) {
    const fee = Number(a.monthlyFee) || 0;
    if (fee <= 0) continue;
    const where = [a.blockName, a.roomNumber ? `Room ${a.roomNumber}` : ''].filter(Boolean).join(', ');
    push(studentId, line('hostel', `Hostel Fee${where ? ` - ${where}` : ''}`, fee));
  }
  return charges;
}

/** Total of the transport/hostel lines on an invoice - used to tell whether an unpaid challan is out of date. */
export function campusChargeTotal(items: any[] | undefined): number {
  return Math.round((items || [])
    .filter((it) => CAMPUS_FEE_HEADS.has(it?.feeHead))
    .reduce((sum, it) => sum + (Number(it.netAmount ?? it.amount) || 0), 0) * 100) / 100;
}
