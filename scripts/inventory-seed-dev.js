// Fills the LOCAL dev database with a clean, realistic shop for testing the inventory by hand.
// Usage (backend folder, with the backend stopped): node scripts/inventory-seed-dev.js
//
// Refuses to run unless MONGO_URI points at the twayba-dev database. It:
//  - deletes all inventory data (inv_* collections) and the website products/orders it seeds,
//  - adds website products (as if added in the website admin) and copies them into inventory,
//  - creates staff logins, VAT, locations, a 3-box wardrobe kit and some stock.
// Some things are left for you to do by hand (see the summary it prints).
import dotenv from "dotenv";
import mongoose from "mongoose";

dotenv.config({ path: ".env.development", quiet: true });
if (!/\/twayba-dev(\?|$)/.test(process.env.MONGO_URI ?? "")) {
  console.error("Refusing: MONGO_URI is not the twayba-dev database.");
  process.exit(1);
}

await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.db;
console.log("Database:", db.databaseName);

const SEED = "inventory-seed"; // marks the website products/orders this script owns

// ------------------------------------------------------------------ 1. clean
for (const { name } of await db.listCollections().toArray()) {
  if (name.startsWith("inv_")) await db.collection(name).deleteMany({});
}
await db.collection("products").deleteMany({ seededBy: SEED });
await db.collection("orders").deleteMany({ seededBy: SEED });
console.log("✓ Inventory data cleared");

// ------------------------------------------------------------------ 2. website products
const img = (text) => `https://placehold.co/600x600/png?text=${encodeURIComponent(text)}`;
const variant = (color, dimensions, price) => ({ _id: new mongoose.Types.ObjectId(), color, dimensions, price, stock: 0, images: [] });
const now = new Date();
const webProducts = [
  { name: "Nordic Dining Chair", category: "Chairs", brand: "Nordic", price: 49.5, sku: "CHAIR-NORDIC",
    variants: [variant("Black", "", 49.5), variant("White", "", 49.5), variant("Oak", "", 54.5)] },
  { name: "Oak Dining Table", category: "Tables", brand: "Nordic", price: 299, sku: "TABLE-OAK", variants: [] },
  { name: "3-Door Wardrobe", category: "Bedroom", brand: "Twayba", price: 450, sku: "WARDROBE-3D", variants: [] },
  { name: "Bunk Bed with Ladder", category: "Bedroom", brand: "Twayba", price: 380, sku: "BUNK-BED", variants: [] },
  { name: "3-Seater Sofa", category: "Sofas", brand: "Comfy", price: 650,
    variants: [variant("Grey", "3 seat", 650), variant("Blue", "3 seat", 650)] },
  { name: "LED Desk Lamp", category: "Lighting", price: 19.99,
    variants: [variant("Gold", "", 19.99), variant("Silver", "", 19.99)] },
  { name: "5-Tier Bookshelf", category: "Storage", price: 89, sku: "SHELF-5T", variants: [] },
  { name: "Garden Bench", category: "Outdoor", price: 120, variants: [] },
].map((p) => ({
  description: `${p.name} – sample product for testing`,
  images: [img(p.name)],
  isDeleted: false,
  seededBy: SEED,
  createdAt: now,
  updatedAt: now,
  ...p,
}));
await db.collection("products").insertMany(webProducts);
console.log(`✓ ${webProducts.length} website products added (as if from the website admin)`);

// ------------------------------------------------------------------ 3. inventory basics
const { hashPassword } = await import("../inventory/lib/password.js");
const { default: User } = await import("../inventory/models/User.js");
const { TaxRate, Product, Variant } = await import("../inventory/models/Catalog.js");
const { updateSettings } = await import("../inventory/services/settings.js");
const { createLocations, ensureSystemLocations } = await import("../inventory/services/locations.js");
const { syncAllFromWebsite } = await import("../inventory/services/websiteSync.js");
const { makeKit, updateProduct } = await import("../inventory/services/products.js");
const { recordManual } = await import("../inventory/services/stock.js");

await User.syncIndexes();
const staff = [
  ["Admin", "admin@inventory.dev", "ADMIN", "Admin12345"],
  ["Maria Manager", "manager@inventory.dev", "MANAGER", "Test12345"],
  ["Wally Warehouse", "warehouse@inventory.dev", "WAREHOUSE", "Test12345"],
  ["Carla Cashier", "cashier@inventory.dev", "CASHIER", "Test12345"],
  ["Dan Driver", "driver@inventory.dev", "DRIVER", "Test12345"],
  ["Vera Viewer", "viewer@inventory.dev", "VIEWER", "Test12345"],
];
const users = {};
for (const [name, email, role, password] of staff) {
  users[role] = await User.create({ name, email, role, passwordHash: await hashPassword(password), active: true });
}
const adminId = String(users.ADMIN._id);
console.log("✓ Staff logins created");

await TaxRate.create({ name: "Standard VAT", rate: 18, isDefault: true, active: true });
await TaxRate.create({ name: "Reduced VAT", rate: 7, isDefault: false, active: true });
await updateSettings(adminId, {
  businessName: "Twayba",
  businessAddress: "Triq il-Kbira, Hamrun, Malta",
  businessPhone: "+356 2100 0000",
  vatNumber: "MT12345678",
  maxDiscountPercent: 10,
});
console.log("✓ VAT rates and business details set");

// ------------------------------------------------------------------ 4. locations
await ensureSystemLocations();
const add = async (type, parentId, names) => createLocations(adminId, { type, parentId, names });
const [hamrun, mosta] = await add("SITE", undefined, ["Hamrun Shop", "Mosta Warehouse"]);
const [ground] = await add("FLOOR", hamrun.id, ["Ground Floor"]);
const [showroom] = await add("ROOM", ground.id, ["Showroom"]);
const [shelfA, shelfB] = await add("SHELF", showroom.id, ["Shelf A", "Shelf B"]);
const [a1, a2, a3] = await add("SPACE", shelfA.id, ["A1", "A2", "A3"]);
const [b1, b2] = await add("SPACE", shelfB.id, ["B1", "B2"]);
const [hall] = await add("ROOM", mosta.id, ["Main Hall"]);
const [rack1, rack2] = await add("SHELF", hall.id, ["Rack 1", "Rack 2"]);
const [m1, m2, m3] = await add("SPACE", rack1.id, ["M1", "M2", "M3"]);
const [m4, m5] = await add("SPACE", rack2.id, ["M4", "M5"]);
console.log("✓ Locations: Hamrun Shop (A1–A3, B1–B2) and Mosta Warehouse (M1–M5)");

// The warehouse worker may only work at Mosta.
await User.updateOne({ _id: users.WAREHOUSE._id }, { siteIds: [mosta.id] });

// ------------------------------------------------------------------ 5. copy website products into inventory
const sync = await syncAllFromWebsite();
console.log(`✓ Website products copied into inventory: ${sync.created} new`);

const productNamed = async (name) => Product.findOne({ name }).lean();
const variantsOf = async (name, kind) => {
  const p = await productNamed(name);
  return Variant.find({ productId: p._id, ...(kind && { kind }) }).sort({ sortOrder: 1 }).lean();
};
const vid = (v) => String(v._id);

// ------------------------------------------------------------------ 6. kit + stock
const wardrobe = (await variantsOf("3-Door Wardrobe"))[0];
await makeKit(adminId, vid(wardrobe), {
  components: [
    { label: "Doors", quantity: 1 },
    { label: "Frame", quantity: 1 },
    { label: "Shelves & fittings", quantity: 1 },
  ],
});
const [boxA, boxB, boxC] = await variantsOf("3-Door Wardrobe", "COMPONENT");

const stockIn = (variant, location, quantity) =>
  recordManual(adminId, { type: "STOCK_IN", variantId: vid(variant), toLocationId: location.id, quantity, reason: "New purchase" });

const [black, white, oak] = await variantsOf("Nordic Dining Chair");
await stockIn(black, a1, 8);
await stockIn(white, a1, 6);
await stockIn(oak, a2, 4);
await stockIn(black, m1, 20);
await stockIn(white, m1, 15);
const [table] = await variantsOf("Oak Dining Table");
await stockIn(table, b1, 2);
await stockIn(table, m2, 5);
// Wardrobe: boxes split over two sites, Box C is short → 3 complete kits at Mosta, spare boxes.
await stockIn(boxA, m3, 4);
await stockIn(boxB, m3, 4);
await stockIn(boxC, m4, 3);
await stockIn(boxA, b2, 1);
await stockIn(boxB, b2, 1);
await stockIn(boxC, b2, 1);
const [grey, blue] = await variantsOf("3-Seater Sofa");
await stockIn(grey, m5, 3);
await stockIn(blue, m5, 2);
const [gold, silver] = await variantsOf("LED Desk Lamp");
await stockIn(gold, a3, 4);
await stockIn(silver, a3, 12);
const [shelf] = await variantsOf("5-Tier Bookshelf");
await stockIn(shelf, b1, 3);
console.log("✓ Stock added");

// Set up (labelled + stocked) — Bunk Bed and Garden Bench stay "Needs setup" for you to do.
for (const [name, minStock] of [
  ["Nordic Dining Chair", 10],
  ["Oak Dining Table", 2],
  ["3-Door Wardrobe", 2],
  ["3-Seater Sofa", 1],
  ["LED Desk Lamp", 10],
  ["5-Tier Bookshelf", 5],
]) {
  const p = await productNamed(name);
  await updateProduct(adminId, String(p._id), { needsSetup: false, minStock });
}
console.log("✓ Products marked as set up (Bunk Bed and Garden Bench left as 'Needs setup')");

await mongoose.disconnect();

console.log(`
──────────────────────────────── READY ────────────────────────────────
Logins (inventory app, http://localhost:5175)
  Admin      admin@inventory.dev      Admin12345
  Manager    manager@inventory.dev    Test12345
  Warehouse  warehouse@inventory.dev  Test12345   (Mosta Warehouse only)
  Cashier    cashier@inventory.dev    Test12345
  Driver     driver@inventory.dev     Test12345
  Viewer     viewer@inventory.dev     Test12345   (read only)

Stock
  Hamrun Shop:      Chairs (A1, A2), Desk lamps (A3), Table + Bookshelf (B1), 1 complete Wardrobe (B2)
  Mosta Warehouse:  Chairs (M1), Table (M2), Wardrobe boxes (M3, M4), Sofas (M5)
  Low stock on purpose: Gold desk lamp (4, min 10), Bookshelf (3, min 5)

Left for you to try
  Bunk Bed + Garden Bench: "Needs setup" — print labels, add stock, make Bunk Bed a 2-box kit
  POS sale, return, transfer, stocktake, orders/deliveries, reports, website order (Cash on delivery)
───────────────────────────────────────────────────────────────────────
`);
