import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { PRODUCT_COLUMNS } from "../src/lib/catalog";
import { emptyQuantities, remainingTotal, summarizeOpenOrders } from "../src/lib/order-quantities";
import { csvAlterations, newWork, readOrderWork } from "../src/lib/order-work";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "jeff-work-"));
const file = path.join(root, "orders.db");
process.env.JEFF_ORDER_DB_PATH = file;
process.env.JEFF_BACKUP_DIR = path.join(root, "backups");
process.env.JEFF_DEPLOYMENT_MODE = "";
const db = await import("../src/lib/db");

function form(made: string, altered: string) {
  const data = new FormData();
  for (const { key } of PRODUCT_COLUMNS) {
    data.set(key, key === "pantQuantity" ? made : "");
    data.set("alter." + key, key === "pantQuantity" ? altered : "");
  }
  return data;
}

try {
  const input = {
    codes: ["TEST-MIXED-01"], companyName: "Test Company", factoryName: "",
    firstDelivery: "", customerName: "", registeredAt: "2026-12-17",
    urgency: "NORMAL" as const, note: "", quantity: 1,
    deliveryRequest: null, initialDelivery: null,
  };
  const mixed = readOrderWork(form("3", "3"));
  assert.ok(mixed);
  assert.equal(db.createOrders({ ...input, ...mixed }).created, 1);
  const [order] = db.listOrders();
  assert.equal(order.quantity, 6);
  assert.equal(order.pantQuantity, 6);
  assert.equal(order.alterations?.pantQuantity, 3);
  assert.equal(newWork(order).pantQuantity, 3);
  assert.equal(db.getMonthlyOrderStatistics()[0].quantity, 6);
  assert.equal(summarizeOpenOrders([order]).quantity, 6);
  const backup = path.join(root, "snapshot.db");
  const raw = new Database(file);
  await raw.backup(backup);
  raw.close();
  assert.equal(db.updateOrder({ ...order, ...readOrderWork(form("2", "4")) }), "updated");
  assert.equal(db.getOrder(order.id)?.alterations?.pantQuantity, 4);
  assert.equal(db.importOrdersFromSqliteBackup(backup).updated, 1);
  assert.equal(db.getOrder(order.id)?.alterations?.pantQuantity, 3);
  assert.equal(db.addOrderDelivery({
    orderId: order.id, deliveredAt: input.registeredAt, note: "",
    ...emptyQuantities(), pantQuantity: 4,
  }), "added");
  assert.equal(remainingTotal(db.getOrder(order.id)!), 2);
  assert.equal(db.updateOrder({ ...order, ...readOrderWork(form("1", "2")) }), "below_delivered");
  assert.equal(db.getOrder(order.id)?.quantity, 6);

  const all = form("", "");
  for (const { key } of PRODUCT_COLUMNS) all.set("alter." + key, "2");
  const onlyAlterations = readOrderWork(all);
  assert.ok(onlyAlterations);
  assert.equal(db.createOrders({ ...input, ...onlyAlterations, codes: ["ALL"] }).created, 1);
  const only = db.listOrders().find(row => row.code === "ALL")!;
  assert.equal(only.quantity, 10);
  assert.deepEqual(newWork(only), emptyQuantities());
  assert.deepEqual(csvAlterations(() => "2"), only.alterations);
  assert.equal(csvAlterations(() => ""), undefined);
  assert.equal(readOrderWork(form("5", ""))?.pantQuantity, 5);
  for (const bad of ["-1", "0.5", "hello", "1e3", "9007199254740992"]) {
    assert.equal(readOrderWork(form("1", bad)), null);
  }
  assert.equal(readOrderWork(form("", "")), null);
  assert.equal(db.updateOrder({ ...order, alterations: { ...emptyQuantities(), pantQuantity: 7 } }),
    "invalid_alterations");

  const legacy = new Database(backup);
  try {
    legacy.exec("ALTER TABLE orders DROP COLUMN alterations_json");
    const before = db.orderContentHash(legacy, order.id);
    assert.ok(before);
    db.ensureDatabaseSchema(legacy);
    assert.equal(db.orderContentHash(legacy, order.id), before);
    assert.equal(legacy.prepare("SELECT alterations_json FROM orders").pluck().get(), null);
  } finally {
    legacy.close();
  }
  assert.equal(db.importOrdersFromSqliteBackup(backup).updated, 1);
  assert.equal(db.getOrder(order.id)?.alterations?.pantQuantity, 3);
  const invalid = new Database(backup);
  invalid.prepare("UPDATE orders SET pant_quantity = 1, quantity = 1").run();
  invalid.close();
  assert.throws(() => db.importOrdersFromSqliteBackup(backup), /导入已撤销/);
  assert.equal(db.getOrder(order.id)?.pantQuantity, 6);
  console.log("Order work passed: mixed, edit, restore, delivery, 5 categories, invalid input, legacy hashes.");
} finally {
  db.closeDatabaseForMigration();
  fs.rmSync(root, { recursive: true, force: true });
}
