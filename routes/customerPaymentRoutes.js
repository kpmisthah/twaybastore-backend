// routes/customerPaymentRoutes.js — admin "Payments": customers paying for an item in instalments (or on delivery).
// Mounted at /api/admin/customer-payments. EVERY route needs an admin login (customer phone numbers and
// money records live here). Amounts go in and out as euros; everything inside is whole cents.
import express from "express";
import mongoose from "mongoose";
import { z } from "zod";
import CustomerPayment from "../models/CustomerPayment.js";
import Product from "../models/Product.js";
import { requireAdmin } from "../middleware/adminAuth.js";
import { compareForList, fromCents, maltaToday, monthlyCents, summarize, toCents } from "../utils/customerPayments.js";

const router = express.Router();
router.use(requireAdmin);

// ---------------------------------------------------------------- helpers

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof z.ZodError) return res.status(400).json({ success: false, message: e.issues[0]?.message || "Invalid input" });
    if (e instanceof HttpError) return res.status(e.status).json({ success: false, message: e.message });
    console.error("customer-payments error:", e);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

const euros2 = (min, max, what) =>
  z
    .number({ invalid_type_error: `${what} must be a number`, required_error: `${what} is required` })
    .min(min, `${what} must be at least ${min}`)
    .max(max, `${what} is too large`)
    .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, `${what}: at most 2 decimal places`);

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const dateOnly = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const email = (req) => req.admin?.email || "admin";

function loadId(raw) {
  if (!mongoose.isValidObjectId(raw)) throw new HttpError(400, "Invalid id");
  return raw;
}

// ---------------------------------------------------------------- validation

const PlanBody = z
  .object({
    customerName: z.string().trim().min(1, "Customer name is required").max(100),
    phone: z.string().trim().min(3, "Phone number is required").max(30),
    email: z.string().trim().max(120).email("That email address doesn't look right").optional().or(z.literal("")),
    address: z.string().trim().max(300).optional(),
    productId: z.string().optional().nullable(),
    productName: z.string().trim().min(1, "Choose a product or type its name").max(150),
    price: euros2(0.01, 10_000_000, "Price"),
    type: z.enum(["MONTHLY", "DELIVERY"]),
    deliveryIncluded: z.boolean().optional(),
    deliveryFee: euros2(0, 10_000, "Delivery fee").optional(),
    months: z.number().int("Months must be a whole number").min(1, "Months must be at least 1").max(60, "At most 60 months").optional(),
    startMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Pick the first month").optional(),
    dueDay: z.number().int().min(1, "Due day must be 1 to 31").max(31, "Due day must be 1 to 31").optional(),
    note: z.string().trim().max(500).optional(),
  })
  .superRefine((v, ctx) => {
    const issue = (message) => ctx.addIssue({ code: "custom", message });
    if (v.type === "MONTHLY" && (!v.months || !v.startMonth || !v.dueDay)) issue("A monthly plan needs the number of months, the first month and the due day");
    if ((v.type === "DELIVERY" || v.deliveryIncluded) && !v.address?.trim()) issue("A delivery address is needed");
    if (v.deliveryIncluded && !(v.deliveryFee >= 0)) issue("Enter the delivery fee");
    const total = toCents(v.price) + (v.deliveryIncluded ? toCents(v.deliveryFee ?? 0) : 0);
    if (v.type === "MONTHLY" && v.months && total < v.months) issue("The total is too small for that many months");
  });

const PaymentBody = z.object({
  amount: euros2(0.01, 10_000_000, "Amount"),
  date: z.string({ required_error: "Pick the payment date", invalid_type_error: "Pick the payment date" }).regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the payment date"),
  method: z.enum(["CASH", "CARD", "BANK_TRANSFER", "OTHER"]).optional(),
  note: z.string().trim().max(300).optional(),
});
const VoidBody = z.object({ reason: z.string().trim().min(3, "Say why this payment is being cancelled").max(300) });

/** The fields stored for a validated plan body (used for create and for edits). */
async function planFields(dto) {
  let product = null;
  if (dto.productId) {
    if (!mongoose.isValidObjectId(dto.productId)) throw new HttpError(400, "Unknown product");
    product = await Product.findById(dto.productId).select("name images").lean();
    if (!product) throw new HttpError(400, "That product no longer exists");
  }
  const priceCents = toCents(dto.price);
  const deliveryFeeCents = dto.deliveryIncluded ? toCents(dto.deliveryFee ?? 0) : 0;
  const monthly = dto.type === "MONTHLY";
  return {
    customerName: dto.customerName,
    phone: dto.phone,
    email: dto.email ?? "",
    address: dto.address ?? "",
    product: product?._id ?? null,
    productName: product?.name ?? dto.productName,
    productImage: product?.images?.[0] ?? "",
    type: dto.type,
    priceCents,
    deliveryIncluded: !!dto.deliveryIncluded,
    deliveryFeeCents,
    totalCents: priceCents + deliveryFeeCents,
    months: monthly ? dto.months : undefined,
    startMonth: monthly ? dto.startMonth : undefined,
    dueDay: monthly ? dto.dueDay : undefined,
    note: dto.note ?? "",
  };
}

// ---------------------------------------------------------------- output

function plain(doc, s) {
  return {
    id: String(doc._id),
    customerName: doc.customerName,
    phone: doc.phone,
    email: doc.email,
    address: doc.address,
    productId: doc.product ? String(doc.product) : null,
    productName: doc.productName,
    productImage: doc.productImage,
    type: doc.type,
    price: fromCents(doc.priceCents),
    deliveryIncluded: doc.deliveryIncluded,
    deliveryFee: fromCents(doc.deliveryFeeCents),
    total: fromCents(doc.totalCents),
    months: doc.months ?? null,
    startMonth: doc.startMonth ?? null,
    dueDay: doc.dueDay ?? null,
    monthly: fromCents(monthlyCents(doc)),
    note: doc.note,
    createdAt: doc.createdAt,
    status: s.status,
    paid: fromCents(s.paidCents),
    outstanding: fromCents(s.outstandingCents),
    overdue: fromCents(s.overdueCents),
    progress: s.progress,
    nextDue: s.nextDue ? { label: s.nextDue.label, dueDate: s.nextDue.dueDate, remaining: fromCents(s.nextDue.remainingCents) } : null,
  };
}

function detail(doc, today) {
  const s = summarize(doc, today);
  return {
    ...plain(doc, s),
    schedule: s.schedule.map((r) => ({
      index: r.index,
      label: r.label,
      month: r.month,
      dueDate: r.dueDate,
      due: fromCents(r.dueCents),
      paid: fromCents(r.paidCents),
      remaining: fromCents(r.dueCents - r.paidCents),
      paidDate: dateOnly(r.paidDate),
      status: r.status,
    })),
    payments: [...doc.payments]
      .sort((a, b) => new Date(b.date) - new Date(a.date) || new Date(b.createdAt) - new Date(a.createdAt))
      .map((p) => ({
        id: String(p._id),
        amount: fromCents(p.cents),
        date: dateOnly(p.date),
        method: p.method,
        note: p.note,
        recordedBy: p.recordedBy,
        voided: p.voided,
        voidedAt: p.voidedAt ?? null,
        voidedBy: p.voidedBy ?? null,
        voidReason: p.voidReason ?? null,
      })),
  };
}

async function getDetail(id) {
  const doc = await CustomerPayment.findById(loadId(id)).lean();
  if (!doc) throw new HttpError(404, "Customer not found");
  return detail(doc, maltaToday());
}

// ---------------------------------------------------------------- routes

// GET /  — the customer list (red first) with the numbers for the cards. ?type=MONTHLY|DELIVERY  ?q=search
router.get(
  "/",
  wrap(async (req, res) => {
    const filter = {};
    if (req.query.type === "MONTHLY" || req.query.type === "DELIVERY") filter.type = req.query.type;
    const docs = await CustomerPayment.find(filter).lean();
    const today = maltaToday();

    const rows = docs.map((doc) => ({ doc, summary: summarize(doc, today) })).sort((a, b) => compareForList({ ...a.doc, summary: a.summary }, { ...b.doc, summary: b.summary }));

    // Card numbers cover everyone on this tab; the search only narrows the list.
    const summary = { count: rows.length, paid: 0, partial: 0, notPaid: 0, outstanding: 0, overdue: 0 };
    for (const { summary: s } of rows) {
      if (s.status === "PAID") summary.paid++;
      else if (s.status === "PARTIAL") summary.partial++;
      else summary.notPaid++;
      summary.outstanding += s.outstandingCents;
      summary.overdue += s.overdueCents;
    }
    summary.outstanding = fromCents(summary.outstanding);
    summary.overdue = fromCents(summary.overdue);

    const q = String(req.query.q ?? "").trim();
    const rx = q ? new RegExp(escapeRegex(q), "i") : null;
    const status = ["PAID", "PARTIAL", "NOT_PAID"].includes(req.query.status) ? req.query.status : null;
    const matches = rows.filter(
      ({ doc, summary: s }) =>
        (!status || s.status === status) && (!rx || rx.test(doc.customerName) || rx.test(doc.phone) || rx.test(doc.productName) || rx.test(doc.email || ""))
    );

    // The list is sent a page at a time (default 25). `all=1` (used by Export) sends everything.
    const all = req.query.all === "1";
    const limit = all ? matches.length : Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const offset = all ? 0 : Math.max(0, parseInt(req.query.offset, 10) || 0);
    const items = matches.slice(offset, offset + limit).map(({ doc, summary: s }) => plain(doc, s));
    res.json({ success: true, data: items, summary, total: matches.length, hasMore: offset + items.length < matches.length });
  })
);

// GET /:id — one customer with the month-by-month table and the payment history
router.get("/:id", wrap(async (req, res) => res.json({ success: true, data: await getDetail(req.params.id) })));

// POST / — add a customer and their plan
router.post(
  "/",
  wrap(async (req, res) => {
    const dto = PlanBody.parse(req.body);
    const doc = await CustomerPayment.create({ ...(await planFields(dto)), createdBy: email(req) });
    res.status(201).json({ success: true, data: await getDetail(doc._id) });
  })
);

// PUT /:id — edit. Contact details any time; price / plan only while nothing is paid on it.
router.put(
  "/:id",
  wrap(async (req, res) => {
    const doc = await CustomerPayment.findById(loadId(req.params.id)).lean();
    if (!doc) throw new HttpError(404, "Customer not found");

    // What was sent, on top of what's saved, so a partial edit still gets the full checks.
    const merged = {
      customerName: doc.customerName,
      phone: doc.phone,
      email: doc.email,
      address: doc.address,
      productId: doc.product ? String(doc.product) : null,
      productName: doc.productName,
      price: fromCents(doc.priceCents),
      type: doc.type,
      deliveryIncluded: doc.deliveryIncluded,
      deliveryFee: fromCents(doc.deliveryFeeCents),
      months: doc.months,
      startMonth: doc.startMonth,
      dueDay: doc.dueDay,
      note: doc.note,
      ...req.body,
    };
    const fields = await planFields(PlanBody.parse(merged));

    const termsChanged =
      fields.type !== doc.type ||
      fields.priceCents !== doc.priceCents ||
      fields.totalCents !== doc.totalCents ||
      (fields.months ?? null) !== (doc.months ?? null) ||
      (fields.startMonth ?? null) !== (doc.startMonth ?? null) ||
      (fields.dueDay ?? null) !== (doc.dueDay ?? null);
    if (termsChanged && doc.paidCents > 0) {
      throw new HttpError(409, "The price and plan can't be changed once a payment has been recorded. Cancel the payments first, or change only the contact details.");
    }
    await CustomerPayment.updateOne({ _id: doc._id }, { $set: fields });
    res.json({ success: true, data: await getDetail(doc._id) });
  })
);

// DELETE /:id — only a customer with no payments on them (added by mistake)
router.delete(
  "/:id",
  wrap(async (req, res) => {
    const id = loadId(req.params.id);
    const result = await CustomerPayment.deleteOne({ _id: id, paidCents: 0, "payments.0": { $exists: false } });
    if (result.deletedCount === 0) {
      const exists = await CustomerPayment.exists({ _id: id });
      if (!exists) throw new HttpError(404, "Customer not found");
      throw new HttpError(409, "This customer has payments on record, so they can't be deleted.");
    }
    res.json({ success: true });
  })
);

// POST /:id/payments — record a payment (it fills the oldest unpaid month first)
router.post(
  "/:id/payments",
  wrap(async (req, res) => {
    const id = loadId(req.params.id);
    const dto = PaymentBody.parse(req.body);
    const doc = await CustomerPayment.findById(id).select("totalCents paidCents").lean();
    if (!doc) throw new HttpError(404, "Customer not found");

    const cents = toCents(dto.amount);
    const remaining = doc.totalCents - doc.paidCents;
    if (remaining <= 0) throw new HttpError(409, "This customer has already paid everything.");
    if (cents > remaining) throw new HttpError(400, `That's more than the remaining €${fromCents(remaining).toFixed(2)}.`);
    const tomorrow = maltaToday(new Date(Date.now() + 86_400_000));
    if (dto.date > tomorrow) throw new HttpError(400, "The payment date can't be in the future.");

    // Only goes in if the paid total is still what we just read (two people can't overpay at once).
    const result = await CustomerPayment.updateOne(
      { _id: id, paidCents: { $lte: doc.totalCents - cents } },
      {
        $push: { payments: { cents, date: new Date(`${dto.date}T00:00:00.000Z`), method: dto.method ?? "CASH", note: dto.note ?? "", recordedBy: email(req) } },
        $inc: { paidCents: cents },
      }
    );
    if (result.modifiedCount === 0) throw new HttpError(409, "Another payment was just added. Refresh and try again.");
    res.status(201).json({ success: true, data: await getDetail(id) });
  })
);

// POST /:id/payments/:paymentId/void — cancel a wrong payment (kept in the history, no longer counted)
router.post(
  "/:id/payments/:paymentId/void",
  wrap(async (req, res) => {
    const id = loadId(req.params.id);
    const paymentId = loadId(req.params.paymentId);
    const { reason } = VoidBody.parse(req.body);
    const doc = await CustomerPayment.findById(id).select("payments").lean();
    if (!doc) throw new HttpError(404, "Customer not found");
    const payment = doc.payments.find((p) => String(p._id) === paymentId);
    if (!payment) throw new HttpError(404, "Payment not found");
    if (payment.voided) throw new HttpError(409, "That payment is already cancelled.");

    const result = await CustomerPayment.updateOne(
      { _id: id, payments: { $elemMatch: { _id: paymentId, voided: false } } },
      {
        $set: { "payments.$.voided": true, "payments.$.voidedAt": new Date(), "payments.$.voidedBy": email(req), "payments.$.voidReason": reason },
        $inc: { paidCents: -payment.cents },
      }
    );
    if (result.modifiedCount === 0) throw new HttpError(409, "That payment was just changed. Refresh and try again.");
    res.json({ success: true, data: await getDetail(id) });
  })
);

export default router;
