// models/CustomerPayment.js — what a customer owes the shop and what they have paid (admin "Payments" page).
// Amounts are whole cents. Whether a plan is red / yellow / green is never stored: it is worked out
// from the payments (see utils/customerPayments.js), so it can't go out of date.
import mongoose from "mongoose";

const paymentSchema = new mongoose.Schema(
  {
    cents: { type: Number, required: true, min: 1 },
    date: { type: Date, required: true },
    method: { type: String, enum: ["CASH", "CARD", "BANK_TRANSFER", "OTHER"], default: "CASH" },
    note: { type: String, default: "", maxlength: 300 },
    recordedBy: { type: String, default: "" }, // admin email
    // A wrong payment is cancelled, never deleted: it stays in the history but no longer counts.
    voided: { type: Boolean, default: false },
    voidedAt: { type: Date },
    voidedBy: { type: String },
    voidReason: { type: String, maxlength: 300 },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

const customerPaymentSchema = new mongoose.Schema(
  {
    customerName: { type: String, required: true, trim: true, maxlength: 100 },
    phone: { type: String, required: true, trim: true, maxlength: 30 },
    email: { type: String, trim: true, lowercase: true, default: "" },
    address: { type: String, trim: true, default: "", maxlength: 300 },

    // The item bought. Name and image are copied so later website changes don't alter old plans.
    product: { type: mongoose.Schema.Types.ObjectId, ref: "Product", default: null },
    productName: { type: String, required: true, trim: true, maxlength: 150 },
    productImage: { type: String, default: "" },

    type: { type: String, enum: ["MONTHLY", "DELIVERY"], required: true },
    priceCents: { type: Number, required: true, min: 1 }, // product price
    deliveryIncluded: { type: Boolean, default: false },
    deliveryFeeCents: { type: Number, default: 0, min: 0 },
    totalCents: { type: Number, required: true, min: 1 }, // price + delivery fee: what the customer owes

    // Monthly plans only
    months: { type: Number, min: 1, max: 60 },
    startMonth: { type: String, match: /^\d{4}-(0[1-9]|1[0-2])$/ }, // "2026-12"
    dueDay: { type: Number, min: 1, max: 31 },

    note: { type: String, default: "", maxlength: 500 },
    payments: [paymentSchema],
    // Sum of payments that count. Kept in step atomically, so two admins can't overpay at once.
    paidCents: { type: Number, default: 0, min: 0 },
    createdBy: { type: String, default: "" },
  },
  { timestamps: true }
);

customerPaymentSchema.index({ createdAt: -1 });
customerPaymentSchema.index({ type: 1 });

export default mongoose.model("CustomerPayment", customerPaymentSchema);
