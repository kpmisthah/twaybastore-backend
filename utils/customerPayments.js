// utils/customerPayments.js — the maths behind the admin "Payments" page.
// All money is whole cents (never floating-point euros). Pure functions: no database, easy to test.
//
// A plan is what a customer owes: a total, split either into monthly instalments (MONTHLY) or one
// payment on delivery (DELIVERY). Payments always fill the OLDEST unpaid instalment first, so the
// admin only enters an amount and a date, never "which month".

export const toCents = (euros) => Math.round(Number(euros) * 100);
export const fromCents = (cents) => Number((cents / 100).toFixed(2));

/** Today as YYYY-MM-DD in Malta (the shop's day, whatever the server's clock says). */
export function maltaToday(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Malta", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const pad = (n) => String(n).padStart(2, "0");

/** "2026-11" + 3 months → { year: 2027, month: 2 } */
function addMonths(startMonth, i) {
  const [y, m] = startMonth.split("-").map(Number);
  const index = y * 12 + (m - 1) + i;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * The instalments of a plan: [{ index, label, month, dueDate, dueCents }].
 * Instalments are equal; the last one takes any leftover cents so they add up exactly to the total.
 */
export function buildSchedule(plan) {
  const total = plan.totalCents;
  if (plan.type === "DELIVERY") {
    return [{ index: 0, label: "On delivery", month: null, dueDate: null, dueCents: total }];
  }
  const n = plan.months;
  const each = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => {
    const { year, month } = addMonths(plan.startMonth, i);
    return {
      index: i,
      label: `${MONTH_NAMES[month - 1]} ${year}`,
      month: `${year}-${pad(month)}`,
      // "Due on the 31st" in a 30-day month (or February) falls on that month's last day.
      dueDate: `${year}-${pad(month)}-${pad(Math.min(plan.dueDay, new Date(Date.UTC(year, month, 0)).getUTCDate()))}`,
      dueCents: i === n - 1 ? total - each * (n - 1) : each,
    };
  });
}

/** The instalment amount shown in forms: the total split evenly (the last one may differ by a few cents). */
export function monthlyCents(plan) {
  return plan.type === "DELIVERY" ? plan.totalCents : Math.floor(plan.totalCents / plan.months);
}

/**
 * Works out where a plan stands. Voided payments are ignored.
 * Returns { schedule, paidCents, outstandingCents, overdueCents, status, progress }.
 *  - schedule rows get paidCents, paidDate and a status:
 *      PAID (fully paid), PARTIAL (some paid), UNPAID (due, nothing paid), UPCOMING (not due yet, nothing paid)
 *  - status of the customer: PAID (everything paid), PARTIAL (paid something), NOT_PAID (paid nothing)
 *  - overdueCents: what should have been paid by today and hasn't been (monthly plans only)
 */
export function summarize(plan, today = maltaToday()) {
  const payments = (plan.payments ?? [])
    .filter((p) => !p.voided)
    .slice()
    .sort((a, b) => new Date(a.date) - new Date(b.date) || new Date(a.createdAt ?? 0) - new Date(b.createdAt ?? 0));

  const schedule = buildSchedule(plan).map((row) => ({ ...row, paidCents: 0, paidDate: null }));

  // Pour each payment into the oldest instalment that still has room.
  let current = 0;
  let paidCents = 0;
  for (const p of payments) {
    let left = p.cents;
    paidCents += p.cents;
    while (left > 0 && current < schedule.length) {
      const row = schedule[current];
      const room = row.dueCents - row.paidCents;
      if (room <= 0) {
        current++;
        continue;
      }
      const put = Math.min(room, left);
      row.paidCents += put;
      row.paidDate = p.date;
      left -= put;
      if (row.paidCents >= row.dueCents) current++;
    }
  }

  let overdueCents = 0;
  for (const row of schedule) {
    const due = row.dueDate === null || row.dueDate <= today; // delivery counts as "due now" for colouring
    row.status = row.paidCents >= row.dueCents ? "PAID" : row.paidCents > 0 ? "PARTIAL" : due ? "UNPAID" : "UPCOMING";
    if (row.dueDate !== null && row.dueDate <= today) overdueCents += Math.max(0, row.dueCents - row.paidCents);
  }

  const outstandingCents = Math.max(0, plan.totalCents - paidCents);
  const status = paidCents >= plan.totalCents ? "PAID" : paidCents > 0 ? "PARTIAL" : "NOT_PAID";
  const progress = plan.totalCents > 0 ? Math.min(100, Math.round((paidCents / plan.totalCents) * 100)) : 0;
  const next = schedule.find((r) => r.paidCents < r.dueCents) ?? null;
  return { schedule, paidCents, outstandingCents, overdueCents, status, progress, nextDue: next ? { label: next.label, dueDate: next.dueDate, remainingCents: next.dueCents - next.paidCents } : null };
}

/** List order: red (paid nothing) first, then yellow and behind (most behind first), then yellow up to date, then green. */
export function sortKey(s) {
  if (s.status === "NOT_PAID") return 0;
  if (s.status === "PARTIAL" && s.overdueCents > 0) return 1;
  if (s.status === "PARTIAL") return 2;
  return 3;
}

export function compareForList(a, b) {
  const ka = sortKey(a.summary);
  const kb = sortKey(b.summary);
  if (ka !== kb) return ka - kb;
  if (ka === 1) return b.summary.overdueCents - a.summary.overdueCents; // most behind first
  return new Date(a.createdAt) - new Date(b.createdAt); // waiting longest first
}
