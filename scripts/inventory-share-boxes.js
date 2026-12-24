// Lets the 3m Heavy-Duty Industrial shelf share the arms + surfaces boxes of the 2m Multi-Purpose shelf.
//
// Usage (backend folder):
//   node scripts/inventory-share-boxes.js                      → DRY RUN: only prints what would change
//   node scripts/inventory-share-boxes.js --apply              → does it
//   options: --arms-3m=3 --surfaces-3m=3   units the 3m shelf takes (default 3 = 1.5 boxes; 2m takes 2 = 1 box)
//   --db=twayba            → which database (default: the one in MONGO_URI; the live one is "twayba")
//
// What it does, per colour (Blue / White / Black):
//  - the Multi-Purpose arms (Box B) and surfaces (Box C) become boxes counted in halves (unitsPerBox = 2);
//    the 2m kit needs 2 halves (= 1 box) of each
//  - the 3m kit stops using its own arms/surfaces boxes and uses those same boxes instead (3 halves = 1.5 boxes)
//  - the 3m kit's own arms/surfaces boxes are switched off (active = false) and their barcodes deactivated
// The printed Multi-Purpose labels (TW-000040-0x-B / -C) keep working unchanged.
// Stock already counted for a Multi-Purpose arms/surfaces box is doubled (61 boxes → 122 halves) and each
// doubling is written to the stock history as a "Counted in half-boxes" correction, so history adds up.
// It stops, changing nothing, if a box has stock reserved for an order, if an open order uses one, or if a
// box that would be retired has stock.
// Safe to run twice: a second run finds nothing left to do.
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: ".env.development", quiet: true });

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const APPLY = process.argv.includes("--apply");
const ARMS_3M = Number(arg("arms-3m", 3));
const SURFACES_3M = Number(arg("surfaces-3m", 3));
const OWNER_RX = /multi-purpose\s+garage storage rack/i; // 2m shelf — keeps its labels
const TARGET_RX = /heavy-duty industrial storage rack/i; // 3m shelf — joins the pile
const COLOURS = ["blue", "white", "black"];
const BOX_B = 1;
const BOX_C = 2;

const s = (v) => (v == null ? v : String(v));
const colourOf = (name) => (name ?? "").split("/")[0].trim().toLowerCase();

for (const [k, v] of [["--arms-3m", ARMS_3M], ["--surfaces-3m", SURFACES_3M]]) {
  if (!Number.isInteger(v) || v < 1) {
    console.error(`${k} must be a whole number of halves (3 = one and a half boxes)`);
    process.exit(1);
  }
}

let uri = process.env.MONGO_URI ?? "";
const dbName = arg("db", null);
if (dbName) uri = uri.replace(/\/[^/?]+(\?|$)/, `/${dbName}$1`);
await mongoose.connect(uri);
const db = mongoose.connection.db;
console.log(`Database: ${db.databaseName}   ${APPLY ? "(APPLYING)" : "(dry run — nothing is written)"}`);

const products = db.collection("inv_products");
const variants = db.collection("inv_variants");
const barcodes = db.collection("inv_barcodes");
const levels = db.collection("inv_stock_levels");
const movements = db.collection("inv_stock_movements");
const orders = db.collection("inv_orders");

async function fail(message) {
  console.error(`✗ ${message}`);
  await mongoose.disconnect();
  process.exit(1);
}

const owner = await products.find({ name: OWNER_RX }).toArray();
const target = await products.find({ name: TARGET_RX }).toArray();
if (owner.length !== 1) await fail(`Expected one Multi-Purpose Garage Storage Rack product, found ${owner.length}`);
if (target.length !== 1) await fail(`Expected one Heavy-Duty Industrial Storage Rack product, found ${target.length}`);

const ownerVariants = await variants.find({ productId: owner[0]._id }).toArray();
const targetVariants = await variants.find({ productId: target[0]._id }).toArray();
const byId = new Map([...ownerVariants, ...targetVariants].map((v) => [s(v._id), v]));

const changes = [];
const blockers = [];

for (const colour of COLOURS) {
  const ownerKit = ownerVariants.find((v) => v.kind === "KIT" && colourOf(v.name) === colour);
  const targetKit = targetVariants.find((v) => v.kind === "KIT" && colourOf(v.name) === colour);
  if (!ownerKit || !targetKit) {
    console.log(`– ${colour}: no kit on both products, skipped`);
    continue;
  }
  const boxOf = (kit, index) => {
    const comp = (kit.components ?? []).find((c) => byId.get(s(c.componentVariantId))?.boxIndex === index);
    return comp ? { comp, box: byId.get(s(comp.componentVariantId)) } : null;
  };
  const shared = [
    { label: "arms", index: BOX_B, units3m: ARMS_3M },
    { label: "surfaces", index: BOX_C, units3m: SURFACES_3M },
  ];
  for (const { label, index, units3m } of shared) {
    const mine = boxOf(ownerKit, index);
    if (!mine) {
      console.log(`– ${colour} ${label}: the 2m kit has no such box, skipped`);
      continue;
    }
    const theirs = boxOf(targetKit, index);
    const alreadyShared = (targetKit.components ?? []).some((c) => s(c.componentVariantId) === s(mine.box._id));
    if (alreadyShared && mine.box.unitsPerBox === 2) continue;

    // Reserved stock / open orders can't be converted safely; a box being retired must be empty.
    if (await levels.countDocuments({ variantId: mine.box._id, reserved: { $gt: 0 } })) blockers.push(`${colour} ${label}: ${mine.box.code} has stock reserved for an order`);
    if (await orders.countDocuments({ "allocations.variantId": mine.box._id, status: { $nin: ["DELIVERED", "CANCELLED", "RETURNED"] } })) {
      blockers.push(`${colour} ${label}: an open order uses ${mine.box.code}`);
    }
    if (theirs && !alreadyShared && (await levels.countDocuments({ variantId: theirs.box._id, $or: [{ onHand: { $gt: 0 } }, { reserved: { $gt: 0 } }] }))) {
      blockers.push(`${colour} ${label}: ${theirs.box.code} (to be retired) has stock`);
    }
    const toConvert = mine.box.unitsPerBox === 2 ? [] : await levels.find({ variantId: mine.box._id, onHand: { $gt: 0 } }).toArray();

    changes.push({ colour, label, ownerKit, targetKit, mine, theirs, alreadyShared, units3m, toConvert });
  }
}

if (blockers.length) {
  console.error("✗ Stopped — nothing was changed:");
  for (const b of blockers) console.error("   • " + b);
  await mongoose.disconnect();
  process.exit(1);
}
if (!changes.length) {
  console.log("Nothing to do — already shared (or no matching kits).");
  await mongoose.disconnect();
  process.exit(0);
}

for (const c of changes) {
  console.log(
    `• ${c.colour} ${c.label}: ${c.mine.box.code} (${c.mine.box.name}) counted in halves; 2m kit ${c.ownerKit.code} takes 2, 3m kit ${c.targetKit.code} takes ${c.units3m}` +
      (c.theirs && !c.alreadyShared ? `; retires own box ${c.theirs.box.code}` : "")
  );
  for (const l of c.toConvert) console.log(`    stock ${l.onHand} boxes → ${l.onHand * 2} halves at location …${s(l.locationId).slice(-4)}`);
  if (!APPLY) continue;

  for (const l of c.toConvert) {
    // Ledger first: an in-correction for the extra halves, so history still adds up to the stock level.
    await movements.insertOne({
      type: "ADJUSTMENT",
      variantId: c.mine.box._id,
      quantity: l.onHand,
      fromLocationId: null,
      toLocationId: l.locationId,
      userId: null,
      reason: "Counted in half-boxes",
      note: `Box is now shared by the 2m and 3m shelf: ${l.onHand} boxes = ${l.onHand * 2} halves`,
      reference: null,
      createdAt: new Date(),
    });
    await levels.updateOne({ _id: l._id }, { $set: { onHand: l.onHand * 2 }, $currentDate: { updatedAt: true } });
  }
  await variants.updateOne({ _id: c.mine.box._id }, { $set: { unitsPerBox: 2 } });
  await variants.updateOne(
    { _id: c.ownerKit._id, "components.componentVariantId": c.mine.box._id },
    { $set: { "components.$.quantity": 2 } }
  );
  if (!c.alreadyShared) {
    if (c.theirs) {
      await variants.updateOne({ _id: c.targetKit._id }, { $pull: { components: { componentVariantId: c.theirs.box._id } } });
      await variants.updateOne({ _id: c.theirs.box._id }, { $set: { active: false } });
      await barcodes.updateMany({ variantId: c.theirs.box._id, active: true }, { $set: { active: false, deactivatedAt: new Date() } });
    }
    await variants.updateOne(
      { _id: c.targetKit._id },
      { $push: { components: { componentVariantId: c.mine.box._id, quantity: c.units3m } } }
    );
  }
}

console.log(APPLY ? `\n✓ Done (${changes.length} boxes).` : `\nDry run only — add --apply to do it.`);
await mongoose.disconnect();
