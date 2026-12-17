import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  calculateTotalQuantity,
  type ProductQuantityKey,
} from "@/lib/catalog";
import { chinaToday, cleanDate, nowIso, optionalDate } from "@/lib/date";
import { validAlterations } from "@/lib/order-work";
import { scheduleLocalCloudSync } from "@/lib/local-sync-scheduler";
import type {
  AddOrderDeliveryInput,
  CreateOrdersInput,
  DeliveryQuantities,
  ImportOrderInput,
  ImportOrdersResult,
  OrderDeliveryRecord,
  OrderEventType,
  OrderEventRecord,
  MonthlyOrderStatistics,
  OrderRecord,
  OrderStatus,
  ReturnOrderInput,
  UpdateOrderDeliveryRequestInput,
  UpdateOrderInput,
  UrgencyLevel,
} from "@/lib/types";

type OrderRow = {
  alterations_json: string | null;
  id: string;
  code: string;
  company_name: string | null;
  factory_name: string | null;
  first_delivery: string | null;
  request_suit_quantity: number | null;
  request_jacket_quantity: number | null;
  request_pant_quantity: number | null;
  request_vest_quantity: number | null;
  request_coat_quantity: number | null;
  delivery_request_date: string | null;
  delivery_request_note: string | null;
  delivery_request_updated_at: string | null;
  customer_name: string | null;
  product_name: string | null;
  quantity: number;
  suit_quantity: number | null;
  jacket_quantity: number | null;
  pant_quantity: number | null;
  vest_quantity: number | null;
  coat_quantity: number | null;
  extra_fee: number | null;
  registered_at: string;
  status: string;
  written_off_at: string | null;
  returned_at: string | null;
  return_note: string | null;
  return_suit_quantity: number | null;
  return_jacket_quantity: number | null;
  return_pant_quantity: number | null;
  return_vest_quantity: number | null;
  return_coat_quantity: number | null;
  urgency: string;
  partial_quantity: number | null;
  partial_date: string | null;
  partial_note: string | null;
  note: string | null;
  created_at: string;
  updated_at: string;
};

type OrderEventRow = {
  id: string;
  order_id: string;
  order_code: string | null;
  type: string;
  detail: string | null;
  created_at: string;
};

type OrderDeliveryRow = {
  id: string;
  order_id: string;
  delivered_at: string;
  suit_quantity: number | null;
  jacket_quantity: number | null;
  pant_quantity: number | null;
  vest_quantity: number | null;
  coat_quantity: number | null;
  uncategorized_quantity: number | null;
  note: string | null;
  source: string | null;
  created_at: string;
};

const globalForDb = globalThis as typeof globalThis & {
  __jeffOrderDb?: Database.Database;
};

const DB_PATH = process.env.JEFF_ORDER_DB_PATH
  ? path.resolve(process.env.JEFF_ORDER_DB_PATH)
  : path.join(process.cwd(), "data", "orders.db");
const BACKUP_DIR = process.env.JEFF_BACKUP_DIR
  ? path.resolve(process.env.JEFF_BACKUP_DIR)
  : path.join(path.dirname(DB_PATH), "backups");
const SCHEMA_VERSION = "2026-12-17-v10-order-alterations";

function productValues(input: Record<ProductQuantityKey, number>) {
  return {
    suitQuantity: input.suitQuantity,
    jacketQuantity: input.jacketQuantity,
    pantQuantity: input.pantQuantity,
    vestQuantity: input.vestQuantity,
    coatQuantity: input.coatQuantity,
  };
}

type ReturnQuantityKey =
  | "returnSuitQuantity"
  | "returnJacketQuantity"
  | "returnPantQuantity"
  | "returnVestQuantity"
  | "returnCoatQuantity";

const RETURN_QUANTITY_FIELDS = [
  { key: "suitQuantity", returnKey: "returnSuitQuantity", label: "套装" },
  { key: "jacketQuantity", returnKey: "returnJacketQuantity", label: "单衫" },
  { key: "pantQuantity", returnKey: "returnPantQuantity", label: "单裤" },
  { key: "vestQuantity", returnKey: "returnVestQuantity", label: "马甲" },
  { key: "coatQuantity", returnKey: "returnCoatQuantity", label: "大衣" },
] as const satisfies ReadonlyArray<{
  key: ProductQuantityKey;
  returnKey: ReturnQuantityKey;
  label: string;
}>;

function returnProductValues(input: ReturnOrderInput | ImportOrderInput) {
  return {
    returnSuitQuantity: input.returnSuitQuantity,
    returnJacketQuantity: input.returnJacketQuantity,
    returnPantQuantity: input.returnPantQuantity,
    returnVestQuantity: input.returnVestQuantity,
    returnCoatQuantity: input.returnCoatQuantity,
  };
}

function returnQuantityTotal(
  input: Pick<
    ReturnOrderInput,
    | "returnSuitQuantity"
    | "returnJacketQuantity"
    | "returnPantQuantity"
    | "returnVestQuantity"
    | "returnCoatQuantity"
  >,
) {
  return (
    input.returnSuitQuantity +
    input.returnJacketQuantity +
    input.returnPantQuantity +
    input.returnVestQuantity +
    input.returnCoatQuantity
  );
}

function tableExists(db: Database.Database, table: string) {
  return Boolean(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table),
  );
}

function tableColumns(db: Database.Database, table: string) {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;

  return new Set(rows.map((row) => row.name));
}

function textValue(row: Record<string, unknown>, key: string, fallback = "") {
  const value = row[key];

  if (value === null || value === undefined) {
    return fallback;
  }

  return String(value).trim();
}

function positiveValue(
  row: Record<string, unknown>,
  key: string,
  fallback = 0,
) {
  const value = Number.parseInt(textValue(row, key), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function nullablePositiveValue(row: Record<string, unknown>, key: string) {
  const value = positiveValue(row, key, 0);
  return value > 0 ? value : null;
}

function sqliteImportStatus(
  row: Record<string, unknown>,
  writtenOffAt: string | null,
  returnedAt: string | null,
): OrderStatus {
  const status = toStatus(textValue(row, "status"));

  if (status !== "PENDING") {
    return status;
  }

  if (returnedAt) {
    return "RETURNED";
  }

  if (writtenOffAt) {
    return "WRITTEN_OFF";
  }

  if (
    nullablePositiveValue(row, "partial_quantity") ||
    optionalDate(textValue(row, "partial_date")) ||
    textValue(row, "partial_note")
  ) {
    return "PARTIAL";
  }

  return "PENDING";
}

function returnQuantityLimitMessage(
  input: ReturnOrderInput,
  order: OrderRecord,
) {
  const categoryTotal = calculateTotalQuantity(productValues(order));

  if (categoryTotal <= 0) {
    return returnQuantityTotal(input) > order.quantity
      ? "返厂总数不能超过原订单总数"
      : null;
  }

  const exceededLabels = RETURN_QUANTITY_FIELDS.filter(
    (item) => input[item.returnKey] > order[item.key],
  ).map((item) => item.label);

  return exceededLabels.length > 0
    ? `${exceededLabels.join("、")}返厂数量不能超过原订单数量`
    : null;
}

function totalQuantity(input: Record<ProductQuantityKey, number>, fallback = 1) {
  const total = calculateTotalQuantity(input);
  return total > 0 ? total : fallback;
}

function deliveryQuantityTotal(input: DeliveryQuantities) {
  return calculateTotalQuantity(input);
}

function categorizedDeliveryTotals(deliveries: OrderDeliveryRecord[]) {
  return deliveries.reduce<DeliveryQuantities>(
    (totals, delivery) => ({
      suitQuantity: totals.suitQuantity + delivery.suitQuantity,
      jacketQuantity: totals.jacketQuantity + delivery.jacketQuantity,
      pantQuantity: totals.pantQuantity + delivery.pantQuantity,
      vestQuantity: totals.vestQuantity + delivery.vestQuantity,
      coatQuantity: totals.coatQuantity + delivery.coatQuantity,
    }),
    {
      suitQuantity: 0,
      jacketQuantity: 0,
      pantQuantity: 0,
      vestQuantity: 0,
      coatQuantity: 0,
    },
  );
}

function totalDeliveredQuantity(deliveries: OrderDeliveryRecord[]) {
  return deliveries.reduce(
    (total, delivery) =>
      total +
      deliveryQuantityTotal(delivery) +
      delivery.uncategorizedQuantity,
    0,
  );
}

function deliverySummary(input: DeliveryQuantities) {
  return RETURN_QUANTITY_FIELDS.filter((item) => input[item.key] > 0)
    .map((item) => `${item.label}${input[item.key]}`)
    .join(" ");
}

function mapDelivery(row: OrderDeliveryRow): OrderDeliveryRecord {
  const source =
    row.source === "LEGACY" || row.source === "IMPORTED"
      ? row.source
      : "STRUCTURED";

  return {
    id: row.id,
    orderId: row.order_id,
    deliveredAt: row.delivered_at,
    suitQuantity: row.suit_quantity ?? 0,
    jacketQuantity: row.jacket_quantity ?? 0,
    pantQuantity: row.pant_quantity ?? 0,
    vestQuantity: row.vest_quantity ?? 0,
    coatQuantity: row.coat_quantity ?? 0,
    uncategorizedQuantity: row.uncategorized_quantity ?? 0,
    note: row.note ?? "",
    source,
    createdAt: row.created_at,
  };
}

function deliveryRows(db: Database.Database, orderId?: string) {
  const sql = orderId
    ? `SELECT * FROM order_deliveries
       WHERE order_id = ?
       ORDER BY delivered_at ASC, created_at ASC`
    : `SELECT * FROM order_deliveries
       ORDER BY delivered_at ASC, created_at ASC`;

  return (orderId ? db.prepare(sql).all(orderId) : db.prepare(sql).all()) as
    OrderDeliveryRow[];
}

function insertDelivery(
  db: Database.Database,
  input: AddOrderDeliveryInput,
  options?: {
    id?: string;
    uncategorizedQuantity?: number;
    source?: OrderDeliveryRecord["source"];
    createdAt?: string;
  },
) {
  db.prepare(`
    INSERT OR IGNORE INTO order_deliveries (
      id, order_id, delivered_at,
      suit_quantity, jacket_quantity, pant_quantity, vest_quantity, coat_quantity,
      uncategorized_quantity, note, source, created_at
    )
    VALUES (
      @id, @orderId, @deliveredAt,
      @suitQuantity, @jacketQuantity, @pantQuantity, @vestQuantity, @coatQuantity,
      @uncategorizedQuantity, @note, @source, @createdAt
    )
  `).run({
    id: options?.id ?? randomUUID(),
    orderId: input.orderId,
    deliveredAt: input.deliveredAt,
    ...productValues(input),
    uncategorizedQuantity: options?.uncategorizedQuantity ?? 0,
    note: input.note || null,
    source: options?.source ?? "STRUCTURED",
    createdAt: options?.createdAt ?? nowIso(),
  });
}

function ensureColumn(
  db: Database.Database,
  table: string,
  column: string,
  definition: string,
) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
  }>;

  if (!columns.some((item) => item.name === column)) {
    db.prepare(`ALTER TABLE ${table} ADD COLUMN ${definition}`).run();
  }
}

function createOrdersTableSql(tableName: string) {
  return `
    CREATE TABLE ${tableName} (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL COLLATE NOCASE,
      company_name TEXT,
      factory_name TEXT,
      first_delivery TEXT,
      request_suit_quantity INTEGER NOT NULL DEFAULT 0,
      request_jacket_quantity INTEGER NOT NULL DEFAULT 0,
      request_pant_quantity INTEGER NOT NULL DEFAULT 0,
      request_vest_quantity INTEGER NOT NULL DEFAULT 0,
      request_coat_quantity INTEGER NOT NULL DEFAULT 0,
      delivery_request_date TEXT,
      delivery_request_note TEXT,
      delivery_request_updated_at TEXT,
      customer_name TEXT,
      product_name TEXT,
      quantity INTEGER NOT NULL DEFAULT 1,
      suit_quantity INTEGER NOT NULL DEFAULT 0,
      jacket_quantity INTEGER NOT NULL DEFAULT 0,
      pant_quantity INTEGER NOT NULL DEFAULT 0,
      vest_quantity INTEGER NOT NULL DEFAULT 0,
      coat_quantity INTEGER NOT NULL DEFAULT 0,
      alterations_json TEXT,
      extra_fee INTEGER NOT NULL DEFAULT 0,
      registered_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING',
      written_off_at TEXT,
      returned_at TEXT,
      return_note TEXT,
      return_suit_quantity INTEGER NOT NULL DEFAULT 0,
      return_jacket_quantity INTEGER NOT NULL DEFAULT 0,
      return_pant_quantity INTEGER NOT NULL DEFAULT 0,
      return_vest_quantity INTEGER NOT NULL DEFAULT 0,
      return_coat_quantity INTEGER NOT NULL DEFAULT 0,
      urgency TEXT NOT NULL DEFAULT 'NORMAL',
      partial_quantity INTEGER,
      partial_date TEXT,
      partial_note TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `;
}

function hasGlobalCodeUniqueConstraint(db: Database.Database) {
  const indexes = db.prepare("PRAGMA index_list('orders')").all() as Array<{
    name: string;
    unique: number;
  }>;

  return indexes.some((index) => {
    if (!index.unique) {
      return false;
    }

    const columns = db
      .prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`)
      .all() as Array<{ name: string }>;

    return columns.length === 1 && columns[0]?.name === "code";
  });
}

function rebuildOrdersWithoutGlobalCodeUnique(db: Database.Database) {
  if (!hasGlobalCodeUniqueConstraint(db)) {
    return;
  }

  const previousForeignKeys = db.pragma("foreign_keys", { simple: true }) as
    | number
    | string;
  db.pragma("foreign_keys = OFF");

  try {
    db.transaction(() => {
      db.exec("DROP TABLE IF EXISTS orders_v3_company_code");
      db.exec(createOrdersTableSql("orders_v3_company_code"));
      db.exec(`
        INSERT INTO orders_v3_company_code (
          id, code, company_name, factory_name, first_delivery,
          request_suit_quantity, request_jacket_quantity, request_pant_quantity,
          request_vest_quantity, request_coat_quantity, delivery_request_date,
          delivery_request_note, delivery_request_updated_at,
          customer_name, product_name,
          quantity, suit_quantity, jacket_quantity, pant_quantity,
          vest_quantity, coat_quantity, alterations_json, extra_fee, registered_at, status,
          written_off_at, returned_at, return_note,
          return_suit_quantity, return_jacket_quantity, return_pant_quantity,
          return_vest_quantity, return_coat_quantity, urgency,
          partial_quantity, partial_date, partial_note, note, created_at, updated_at
        )
        SELECT
          id, code, company_name, factory_name, first_delivery,
          request_suit_quantity, request_jacket_quantity, request_pant_quantity,
          request_vest_quantity, request_coat_quantity, delivery_request_date,
          delivery_request_note, delivery_request_updated_at,
          customer_name, product_name,
          quantity, suit_quantity, jacket_quantity, pant_quantity,
          vest_quantity, coat_quantity, alterations_json, extra_fee, registered_at, status,
          written_off_at, returned_at, return_note,
          return_suit_quantity, return_jacket_quantity, return_pant_quantity,
          return_vest_quantity, return_coat_quantity, urgency,
          partial_quantity, partial_date, partial_note, note, created_at, updated_at
        FROM orders
      `);
      db.exec("DROP TABLE orders");
      db.exec("ALTER TABLE orders_v3_company_code RENAME TO orders");
    })();
  } finally {
    db.pragma(`foreign_keys = ${previousForeignKeys ? "ON" : "OFF"}`);
  }

  recordMigration(db, "2026-06-07-v3-remove-global-code-unique");
}

function ensureOrderIndexes(db: Database.Database) {
  db.exec("DROP INDEX IF EXISTS idx_orders_company_code_unique");
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_orders_code ON orders(code);
    CREATE INDEX IF NOT EXISTS idx_orders_company_code
      ON orders(lower(trim(ifnull(company_name, ''))), lower(trim(code)));
    CREATE INDEX IF NOT EXISTS idx_orders_status_urgency ON orders(status, urgency);
    CREATE INDEX IF NOT EXISTS idx_orders_registered_at ON orders(registered_at);
    CREATE INDEX IF NOT EXISTS idx_orders_written_off_at ON orders(written_off_at);
    CREATE INDEX IF NOT EXISTS idx_orders_company_factory ON orders(company_name, factory_name);
  `);

}

function recordMigration(db: Database.Database, name: string) {
  db.prepare(
    `INSERT OR IGNORE INTO schema_migrations (name, applied_at)
     VALUES (?, ?)`,
  ).run(name, nowIso());
}

function setMeta(db: Database.Database, key: string, value: string) {
  db.prepare(
    `INSERT INTO app_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       updated_at = excluded.updated_at`,
  ).run(key, value, nowIso());
}

function getMeta(db: Database.Database, key: string) {
  const row = db
    .prepare("SELECT value FROM app_meta WHERE key = ? LIMIT 1")
    .get(key) as { value: string } | undefined;

  return row?.value ?? null;
}

export function ensureDatabaseSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS order_events (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      type TEXT NOT NULL,
      detail TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_order_events_order_id ON order_events(order_id);
    CREATE INDEX IF NOT EXISTS idx_order_events_created_at ON order_events(created_at);

    CREATE TABLE IF NOT EXISTS order_entry_submissions (
      submission_key TEXT PRIMARY KEY,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS order_deletions (
      order_id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      company_name TEXT,
      expected_updated_at TEXT NOT NULL,
      expected_hash TEXT NOT NULL,
      deleted_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_order_deletions_deleted_at
      ON order_deletions(deleted_at);
  `);

  const ordersTable = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orders'",
    )
    .get();

  if (!ordersTable) {
    db.exec(createOrdersTableSql("orders"));
  }

  ensureColumn(db, "orders", "company_name", "company_name TEXT");
  ensureColumn(db, "orders", "factory_name", "factory_name TEXT");
  ensureColumn(db, "orders", "first_delivery", "first_delivery TEXT");
  ensureColumn(
    db,
    "orders",
    "request_suit_quantity",
    "request_suit_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "request_jacket_quantity",
    "request_jacket_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "request_pant_quantity",
    "request_pant_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "request_vest_quantity",
    "request_vest_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "request_coat_quantity",
    "request_coat_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "delivery_request_date",
    "delivery_request_date TEXT",
  );
  ensureColumn(
    db,
    "orders",
    "delivery_request_note",
    "delivery_request_note TEXT",
  );
  ensureColumn(
    db,
    "orders",
    "delivery_request_updated_at",
    "delivery_request_updated_at TEXT",
  );
  ensureColumn(
    db,
    "orders",
    "suit_quantity",
    "suit_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "jacket_quantity",
    "jacket_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "pant_quantity",
    "pant_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "vest_quantity",
    "vest_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "coat_quantity",
    "coat_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(db, "orders", "extra_fee", "extra_fee INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "orders", "returned_at", "returned_at TEXT");
  ensureColumn(db, "orders", "return_note", "return_note TEXT");
  ensureColumn(
    db,
    "orders",
    "return_suit_quantity",
    "return_suit_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "return_jacket_quantity",
    "return_jacket_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "return_pant_quantity",
    "return_pant_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "return_vest_quantity",
    "return_vest_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(
    db,
    "orders",
    "return_coat_quantity",
    "return_coat_quantity INTEGER NOT NULL DEFAULT 0",
  );
  ensureColumn(db, "orders", "alterations_json", "alterations_json TEXT");
  rebuildOrdersWithoutGlobalCodeUnique(db);
  ensureOrderIndexes(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_deliveries (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      delivered_at TEXT NOT NULL,
      suit_quantity INTEGER NOT NULL DEFAULT 0,
      jacket_quantity INTEGER NOT NULL DEFAULT 0,
      pant_quantity INTEGER NOT NULL DEFAULT 0,
      vest_quantity INTEGER NOT NULL DEFAULT 0,
      coat_quantity INTEGER NOT NULL DEFAULT 0,
      uncategorized_quantity INTEGER NOT NULL DEFAULT 0,
      note TEXT,
      source TEXT NOT NULL DEFAULT 'STRUCTURED',
      created_at TEXT NOT NULL,
      FOREIGN KEY(order_id) REFERENCES orders(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_order_deliveries_order_id
      ON order_deliveries(order_id);
    CREATE INDEX IF NOT EXISTS idx_order_deliveries_date
      ON order_deliveries(delivered_at, created_at);
  `);
  db.exec(`
    INSERT OR IGNORE INTO order_deliveries (
      id, order_id, delivered_at,
      suit_quantity, jacket_quantity, pant_quantity, vest_quantity, coat_quantity,
      uncategorized_quantity, note, source, created_at
    )
    SELECT
      'legacy-partial-' || id,
      id,
      COALESCE(NULLIF(partial_date, ''), registered_at),
      0, 0, 0, 0, 0,
      partial_quantity,
      partial_note,
      'LEGACY',
      updated_at
    FROM orders
    WHERE partial_quantity IS NOT NULL AND partial_quantity > 0;

    UPDATE orders
    SET status = 'PARTIAL'
    WHERE status = 'PENDING'
      AND EXISTS (
        SELECT 1 FROM order_deliveries
        WHERE order_deliveries.order_id = orders.id
      );
  `);
  recordMigration(db, "2026-06-03-v1-core-orders");
  recordMigration(db, "2026-06-03-v1-product-quantities");
  recordMigration(db, "2026-06-06-v2-company-factory");
  recordMigration(db, "2026-06-07-v3-company-code-identity");
  recordMigration(db, "2026-06-07-v4-return-quantities");
  recordMigration(db, "2026-06-08-v5-first-delivery");
  recordMigration(db, "2026-07-11-v6-order-deliveries");
  recordMigration(db, "2026-07-14-v7-delivery-requests");
  recordMigration(db, "2026-08-03-v8-reusable-order-codes");
  recordMigration(db, "2026-10-21-v9-order-delete-tombstones");
  recordMigration(db, SCHEMA_VERSION);
  setMeta(db, "schema_version", SCHEMA_VERSION);
  setMeta(db, "app_name", "jeff-order-tool");
}

function getDb() {
  if (globalForDb.__jeffOrderDb) {
    ensureDatabaseSchema(globalForDb.__jeffOrderDb);
    return globalForDb.__jeffOrderDb;
  }

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

  const db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  ensureDatabaseSchema(db);

  globalForDb.__jeffOrderDb = db;
  return db;
}

function toStatus(value: string): OrderStatus {
  if (value === "PARTIAL" || value === "RETURNED" || value === "WRITTEN_OFF") {
    return value;
  }
  return "PENDING";
}

function toUrgency(value: string): UrgencyLevel {
  if (value === "URGENT" || value === "VERY_URGENT") {
    return value;
  }
  return "NORMAL";
}

function parseAlterations(value: unknown): DeliveryQuantities | undefined {
  if (value == null) return;
  const parsed = JSON.parse(String(value));
  if (!parsed || typeof parsed !== "object") throw new Error("修改数量格式不正确");
  return productValues(parsed);
}

function mapOrder(
  row: OrderRow,
  deliveries: OrderDeliveryRecord[] = [],
): OrderRecord {
  const quantities = {
    suitQuantity: row.suit_quantity ?? 0,
    jacketQuantity: row.jacket_quantity ?? 0,
    pantQuantity: row.pant_quantity ?? 0,
    vestQuantity: row.vest_quantity ?? 0,
    coatQuantity: row.coat_quantity ?? 0,
  };
  const returnQuantities = {
    returnSuitQuantity: row.return_suit_quantity ?? 0,
    returnJacketQuantity: row.return_jacket_quantity ?? 0,
    returnPantQuantity: row.return_pant_quantity ?? 0,
    returnVestQuantity: row.return_vest_quantity ?? 0,
    returnCoatQuantity: row.return_coat_quantity ?? 0,
  };

  return {
    id: row.id,
    code: row.code,
    companyName: row.company_name ?? "",
    factoryName: row.factory_name ?? "",
    firstDelivery: row.first_delivery ?? "",
    customerName: row.customer_name ?? "",
    quantity: row.quantity,
    alterations: parseAlterations(row.alterations_json) ?? null,
    ...quantities,
    ...returnQuantities,
    registeredAt: row.registered_at,
    status: toStatus(row.status),
    writtenOffAt: row.written_off_at,
    returnedAt: row.returned_at,
    returnNote: row.return_note ?? "",
    urgency: toUrgency(row.urgency),
    partialQuantity: row.partial_quantity,
    partialDate: row.partial_date,
    partialNote: row.partial_note ?? "",
    note: row.note ?? "",
    deliveryRequest: {
      suitQuantity: row.request_suit_quantity ?? 0,
      jacketQuantity: row.request_jacket_quantity ?? 0,
      pantQuantity: row.request_pant_quantity ?? 0,
      vestQuantity: row.request_vest_quantity ?? 0,
      coatQuantity: row.request_coat_quantity ?? 0,
      requestedAt: row.delivery_request_date,
      note: row.delivery_request_note ?? "",
      updatedAt: row.delivery_request_updated_at,
    },
    deliveries,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function insertEvent(
  db: Database.Database,
  orderId: string,
  type: OrderEventType,
  detail?: string,
) {
  db.prepare(
    `INSERT INTO order_events (id, order_id, type, detail, created_at)
     VALUES (@id, @orderId, @type, @detail, @createdAt)`,
  ).run({
    id: randomUUID(),
    orderId,
    type,
    detail: detail ?? null,
    createdAt: nowIso(),
  });
  scheduleLocalCloudSync();
}

function toEventType(value: string): OrderEventType {
  if (
    value === "UPDATED" ||
    value === "DELIVERY_REQUEST_UPDATED" ||
    value === "DELIVERY_REQUEST_CLEARED" ||
    value === "PARTIAL" ||
    value === "FIRST_DELIVERY" ||
    value === "FIRST_DELIVERY_REMOVED" ||
    value === "RETURNED" ||
    value === "WRITTEN_OFF" ||
    value === "RETURN_RESOLVED" ||
    value === "UNDO_WRITTEN_OFF"
  ) {
    return value;
  }

  return "CREATED";
}

function mapEvent(row: OrderEventRow): OrderEventRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    orderCode: row.order_code ?? "",
    type: toEventType(row.type),
    detail: row.detail ?? "",
    createdAt: row.created_at,
  };
}

export function listOrders(month?: string) {
  const db = getDb();
  const monthFilter = month && /^\d{4}-\d{2}$/u.test(month) ? month : null;
  const rows = db
    .prepare(
      monthFilter
        ? `SELECT * FROM orders
           WHERE registered_at LIKE ?
           ORDER BY updated_at DESC, created_at DESC`
        : `SELECT * FROM orders
           ORDER BY updated_at DESC, created_at DESC`,
    )
    .all(...(monthFilter ? [`${monthFilter}-%`] : [])) as OrderRow[];

  const groupedDeliveries = new Map<string, OrderDeliveryRecord[]>();

  for (const row of deliveryRows(db)) {
    const delivery = mapDelivery(row);
    const existing = groupedDeliveries.get(delivery.orderId) ?? [];
    existing.push(delivery);
    groupedDeliveries.set(delivery.orderId, existing);
  }

  return rows.map((row) => mapOrder(row, groupedDeliveries.get(row.id) ?? []));
}

export function getMonthlyOrderStatistics(): MonthlyOrderStatistics[] {
  const rows = getDb()
    .prepare(
      `SELECT
         substr(registered_at, 1, 7) AS month,
         COUNT(*) AS order_count,
         COALESCE(SUM(quantity), 0) AS quantity,
         SUM(CASE WHEN status = 'PENDING' THEN 1 ELSE 0 END) AS pending_orders,
         COALESCE(SUM(CASE WHEN status = 'PENDING' THEN quantity ELSE 0 END), 0) AS pending_quantity,
         SUM(CASE WHEN status = 'PARTIAL' THEN 1 ELSE 0 END) AS partial_orders,
         COALESCE(SUM(CASE WHEN status = 'PARTIAL' THEN quantity ELSE 0 END), 0) AS partial_quantity,
         SUM(CASE WHEN status = 'RETURNED' THEN 1 ELSE 0 END) AS returned_orders,
         COALESCE(SUM(CASE WHEN status = 'RETURNED' THEN quantity ELSE 0 END), 0) AS returned_quantity,
         SUM(CASE WHEN status = 'WRITTEN_OFF' THEN 1 ELSE 0 END) AS written_off_orders,
         COALESCE(SUM(CASE WHEN status = 'WRITTEN_OFF' THEN quantity ELSE 0 END), 0) AS written_off_quantity
       FROM orders
       WHERE registered_at IS NOT NULL AND trim(registered_at) <> ''
       GROUP BY substr(registered_at, 1, 7)
       ORDER BY month DESC`,
    )
    .all() as Array<Record<string, unknown>>;

  return rows.map((row) => ({
    month: String(row.month ?? ""),
    orderCount: Number(row.order_count ?? 0),
    quantity: Number(row.quantity ?? 0),
    pendingOrders: Number(row.pending_orders ?? 0),
    pendingQuantity: Number(row.pending_quantity ?? 0),
    partialOrders: Number(row.partial_orders ?? 0),
    partialQuantity: Number(row.partial_quantity ?? 0),
    returnedOrders: Number(row.returned_orders ?? 0),
    returnedQuantity: Number(row.returned_quantity ?? 0),
    writtenOffOrders: Number(row.written_off_orders ?? 0),
    writtenOffQuantity: Number(row.written_off_quantity ?? 0),
  }));
}

export function getAppMeta(key: string) {
  return getMeta(getDb(), key);
}

export function setAppMeta(key: string, value: string) {
  setMeta(getDb(), key, value);
}

export function getStoredAdminPasswordHash() {
  return getAppMeta("admin_password_hash");
}

export function setStoredAdminPasswordHash(hash: string) {
  setAppMeta("admin_password_hash", hash);
}

export function getDatabasePath() {
  return DB_PATH;
}

export function getDataDirectory() {
  return path.dirname(DB_PATH);
}

export function getBackupDirectory() {
  return BACKUP_DIR;
}

export function closeDatabaseForMigration() {
  const db = globalForDb.__jeffOrderDb;

  if (!db) {
    return;
  }

  try {
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
    delete globalForDb.__jeffOrderDb;
  }
}

export function reopenDatabaseAfterMigration() {
  getDb();
}

export function getOrCreateSessionSecret() {
  const db = getDb();
  const current = getMeta(db, "session_secret");

  if (current) {
    return current;
  }

  const secret = randomBytes(32).toString("base64url");
  setMeta(db, "session_secret", secret);
  return secret;
}

function retentionDays() {
  const parsed = Number.parseInt(
    process.env.JEFF_BACKUP_RETENTION_DAYS ?? "30",
    10,
  );

  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
}

function backupTimestamp() {
  return new Date().toISOString().replaceAll(":", "-").slice(0, 19);
}

function cleanupBackupFiles() {
  if (!fs.existsSync(BACKUP_DIR)) {
    return;
  }

  const cutoff = Date.now() - retentionDays() * 24 * 60 * 60 * 1000;

  for (const item of fs.readdirSync(BACKUP_DIR, { withFileTypes: true })) {
    if (!item.isFile() || !/^jeff-order-.*\.db$/u.test(item.name)) {
      continue;
    }

    const filePath = path.join(BACKUP_DIR, item.name);
    const stat = fs.statSync(filePath);

    if (stat.mtimeMs < cutoff) {
      fs.rmSync(filePath, { force: true });
    }
  }
}

function findOrdersByCompanyCode(
  db: Database.Database,
  companyName: string,
  code: string,
) {
  return db
    .prepare(
      `SELECT id, alterations_json FROM orders
       WHERE lower(trim(code)) = lower(trim(@code))
         AND lower(trim(ifnull(company_name, ''))) = lower(trim(@companyName))
       ORDER BY created_at, id`,
    )
    .all({ code, companyName }) as Array<{ id: string; alterations_json: string | null }>;
}

function duplicateLabel(companyName: string, code: string) {
  return `${companyName || "未选公司"} / ${code}`;
}

export async function createDatabaseBackupFile(kind = "manual") {
  const db = getDb();
  const cleanKind = kind.replaceAll(/[^a-z0-9-]/giu, "-").toLowerCase();
  fs.mkdirSync(BACKUP_DIR, { recursive: true });

  const filename = `jeff-order-${cleanKind}-${backupTimestamp()}.db`;
  const backupPath = path.join(BACKUP_DIR, filename);
  await db.backup(backupPath);
  cleanupBackupFiles();

  const stat = fs.statSync(backupPath);
  setMeta(db, `last_${cleanKind}_backup_at`, nowIso());

  return {
    filename,
    path: backupPath,
    sizeBytes: stat.size,
    createdAt: stat.mtime.toISOString(),
  };
}

export async function ensureDailyDatabaseBackup() {
  const db = getDb();
  const today = chinaToday();

  if (getMeta(db, "last_daily_backup_date") === today) {
    return null;
  }

  const backup = await createDatabaseBackupFile("daily");
  setMeta(db, "last_daily_backup_date", today);
  return backup;
}

export function getBackupSummary() {
  const db = getDb();
  const files = fs.existsSync(BACKUP_DIR)
    ? fs
        .readdirSync(BACKUP_DIR, { withFileTypes: true })
        .filter((item) => item.isFile() && /^jeff-order-.*\.db$/u.test(item.name))
        .map((item) => {
          const filePath = path.join(BACKUP_DIR, item.name);
          const stat = fs.statSync(filePath);

          return {
            filename: item.name,
            path: filePath,
            sizeBytes: stat.size,
            createdAt: stat.mtime.toISOString(),
          };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];

  return {
    directory: BACKUP_DIR,
    files,
    latest: files[0] ?? null,
    lastDailyBackupDate: getMeta(db, "last_daily_backup_date"),
    retentionDays: retentionDays(),
  };
}

export function getDatabaseSummary() {
  const db = getDb();
  const orderRow = db.prepare("SELECT COUNT(*) AS count FROM orders").get() as {
    count: number;
  };
  const eventRow = db
    .prepare("SELECT COUNT(*) AS count FROM order_events")
    .get() as { count: number };
  const stat = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH) : null;

  return {
    path: DB_PATH,
    exists: Boolean(stat),
    sizeBytes: stat?.size ?? 0,
    orders: orderRow.count,
    events: eventRow.count,
    schemaVersion: getMeta(db, "schema_version") ?? SCHEMA_VERSION,
    updatedAt: stat?.mtime.toISOString() ?? null,
  };
}

export function getDatabaseChangeToken() {
  const db = getDb();
  const orders = db
    .prepare("SELECT id, updated_at FROM orders ORDER BY id")
    .all();
  const deliveries = db
    .prepare("SELECT id, order_id, created_at FROM order_deliveries ORDER BY id")
    .all();
  const events = db
    .prepare("SELECT id, order_id, created_at FROM order_events ORDER BY id")
    .all();
  const deletions = db.prepare("SELECT * FROM order_deletions ORDER BY order_id").all();

  return createHash("sha256")
    .update(JSON.stringify({ orders, deliveries, events, deletions }), "utf8")
    .digest("hex");
}

export async function createDatabaseBackup() {
  const db = getDb();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "jeff-order-backup-"));
  const backupPath = path.join(tempDir, "orders-backup.db");

  try {
    await db.backup(backupPath);
    return fs.readFileSync(backupPath);
  } finally {
    fs.rmSync(tempDir, { force: true, recursive: true });
  }
}

export function listOrderEvents(limit = 80) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT e.id,
              e.order_id,
              o.code AS order_code,
              e.type,
              e.detail,
              e.created_at
       FROM order_events e
       LEFT JOIN orders o ON o.id = e.order_id
       ORDER BY e.created_at DESC
       LIMIT ?`,
    )
    .all(limit) as OrderEventRow[];

  return rows.map(mapEvent);
}

export function getOrder(id: string) {
  const db = getDb();
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as
    | OrderRow
    | undefined;

  return row
    ? mapOrder(row, deliveryRows(db, id).map(mapDelivery))
    : null;
}

export function createOrders(
  input: CreateOrdersInput,
  options: { requireDuplicateConfirmation?: boolean; confirmDuplicates?: boolean } = {},
): {
  created: number;
  reused: Array<{ label: string; total: number }>;
  alreadySubmitted: boolean;
  duplicateLabels?: string[];
} {
  const db = getDb();

  return db.transaction(() => {
    if (
      input.submissionKey &&
      db
        .prepare(
          "SELECT submission_key FROM order_entry_submissions WHERE submission_key = ?",
        )
        .get(input.submissionKey)
    ) {
      return { created: 0, reused: [], alreadySubmitted: true };
    }

    // Check the whole batch before writing anything, using current database data.
    if (options.requireDuplicateConfirmation && !options.confirmDuplicates) {
      const duplicateLabels = input.codes
        .filter((code) => findOrdersByCompanyCode(db, input.companyName, code).length > 0)
        .map((code) => duplicateLabel(input.companyName, code));
      if (duplicateLabels.length > 0) {
        return { created: 0, reused: [], alreadySubmitted: false, duplicateLabels };
      }
    }

    const now = nowIso();
    const reused: Array<{ label: string; total: number }> = [];
    let created = 0;

    const insert = db.prepare(`
      INSERT INTO orders (
        id, code, company_name, factory_name, first_delivery, customer_name, quantity,
        suit_quantity, jacket_quantity, pant_quantity, vest_quantity,
        coat_quantity, alterations_json,
        request_suit_quantity, request_jacket_quantity, request_pant_quantity,
        request_vest_quantity, request_coat_quantity, delivery_request_date,
        delivery_request_note, delivery_request_updated_at,
        registered_at, status, urgency, note,
        created_at, updated_at
      )
      VALUES (
        @id, @code, @companyName, @factoryName, @firstDelivery, @customerName, @quantity,
        @suitQuantity, @jacketQuantity, @pantQuantity, @vestQuantity,
        @coatQuantity, @alterationsJson,
        @requestSuitQuantity, @requestJacketQuantity, @requestPantQuantity,
        @requestVestQuantity, @requestCoatQuantity, @deliveryRequestDate,
        @deliveryRequestNote, @deliveryRequestUpdatedAt,
        @registeredAt, @status, @urgency, @note,
        @createdAt, @updatedAt
      )
    `);
    const quantities = productValues(input);
    const quantity = totalQuantity(quantities, input.quantity);
    if (input.alterations && !validAlterations(quantities, input.alterations)) {
      throw new Error("修改数量不能超过对应品类的合计");
    }
    const deliveryRequest = input.deliveryRequest;
    const hasDeliveryRequest = Boolean(
      deliveryRequest &&
        (deliveryQuantityTotal(deliveryRequest) > 0 ||
          deliveryRequest.note.trim()),
    );
    const initialDeliveryTotal = input.initialDelivery
      ? deliveryQuantityTotal(input.initialDelivery) +
        input.initialDelivery.uncategorizedQuantity
      : 0;

    for (const code of input.codes) {
      const existingCount = findOrdersByCompanyCode(
        db,
        input.companyName,
        code,
      ).length;
      if (existingCount > 0) {
        reused.push({
          label: duplicateLabel(input.companyName, code),
          total: existingCount + 1,
        });
      }

      const id = randomUUID();
      insert.run({
        id,
        code,
        companyName: input.companyName || null,
        factoryName: input.factoryName || null,
        firstDelivery: input.firstDelivery || null,
        customerName: input.customerName || null,
        quantity,
        ...quantities,
        alterationsJson: input.alterations ? JSON.stringify(productValues(input.alterations)) : null,
        requestSuitQuantity: deliveryRequest?.suitQuantity ?? 0,
        requestJacketQuantity: deliveryRequest?.jacketQuantity ?? 0,
        requestPantQuantity: deliveryRequest?.pantQuantity ?? 0,
        requestVestQuantity: deliveryRequest?.vestQuantity ?? 0,
        requestCoatQuantity: deliveryRequest?.coatQuantity ?? 0,
        deliveryRequestDate: hasDeliveryRequest
          ? deliveryRequest!.requestedAt
          : null,
        deliveryRequestNote: hasDeliveryRequest
          ? deliveryRequest!.note || null
          : null,
        deliveryRequestUpdatedAt: hasDeliveryRequest ? now : null,
        registeredAt: input.registeredAt,
        status: initialDeliveryTotal > 0 ? "PARTIAL" : "PENDING",
        urgency: input.urgency,
        note: input.note || null,
        createdAt: now,
        updatedAt: now,
      });
      insertEvent(
        db,
        id,
        "CREATED",
        `登记号码 ${code}；公司 ${input.companyName || "未选公司"}${
          input.firstDelivery ? `；${input.firstDelivery}` : ""
        }`,
      );
      if (hasDeliveryRequest && deliveryRequest) {
        insertEvent(
          db,
          id,
          "DELIVERY_REQUEST_UPDATED",
          `客户要求先交 ${deliveryRequest.requestedAt}：${[
            deliverySummary(deliveryRequest),
            deliveryRequest.note,
          ]
            .filter(Boolean)
            .join("；")}`,
        );
      }
      if (input.initialDelivery && initialDeliveryTotal > 0) {
        insertDelivery(db, {
          orderId: id,
          deliveredAt: input.initialDelivery.deliveredAt,
          note: input.initialDelivery.note,
          ...productValues(input.initialDelivery),
        });
        const deliveryText = RETURN_QUANTITY_FIELDS.filter(
          (item) => input.initialDelivery![item.key] > 0,
        )
          .map((item) => `${item.label}${input.initialDelivery![item.key]}`)
          .join(" ");
        insertEvent(
          db,
          id,
          "FIRST_DELIVERY",
          `首批先交 ${input.initialDelivery.deliveredAt}：${deliveryText}`,
        );
      }
      created += 1;
    }

    if (input.submissionKey) {
      db.prepare(
        `INSERT INTO order_entry_submissions (submission_key, created_at)
         VALUES (?, ?)`,
      ).run(input.submissionKey, now);
    }

    return { created, reused, alreadySubmitted: false };
  }).immediate();
}

export function importOrders(input: ImportOrderInput[]): ImportOrdersResult {
  const db = getDb();

  return db.transaction(() => {
    const now = nowIso();
    const skipped: string[] = [];
    let created = 0;
    let updated = 0;

    const insert = db.prepare(`
      INSERT INTO orders (
        id, code, company_name, factory_name, first_delivery, customer_name, quantity,
        suit_quantity, jacket_quantity, pant_quantity, vest_quantity,
        coat_quantity, alterations_json,
        request_suit_quantity, request_jacket_quantity, request_pant_quantity,
        request_vest_quantity, request_coat_quantity, delivery_request_date,
        delivery_request_note, delivery_request_updated_at,
        registered_at, status, written_off_at, urgency,
        returned_at, return_note, return_suit_quantity, return_jacket_quantity,
        return_pant_quantity, return_vest_quantity, return_coat_quantity,
        partial_quantity, partial_date, partial_note, note,
        created_at, updated_at
      )
      VALUES (
        @id, @code, @companyName, @factoryName, @firstDelivery, @customerName, @quantity,
        @suitQuantity, @jacketQuantity, @pantQuantity, @vestQuantity,
        @coatQuantity, @alterationsJson,
        @requestSuitQuantity, @requestJacketQuantity, @requestPantQuantity,
        @requestVestQuantity, @requestCoatQuantity, @deliveryRequestDate,
        @deliveryRequestNote, @deliveryRequestUpdatedAt,
        @registeredAt, @status, @writtenOffAt, @urgency,
        @returnedAt, @returnNote, @returnSuitQuantity, @returnJacketQuantity,
        @returnPantQuantity, @returnVestQuantity, @returnCoatQuantity,
        @partialQuantity, @partialDate, @partialNote, @note,
        @createdAt, @updatedAt
      )
    `);
    const update = db.prepare(`
      UPDATE orders
      SET company_name = @companyName,
          factory_name = @factoryName,
          first_delivery = @firstDelivery,
          customer_name = @customerName,
          quantity = @quantity,
          suit_quantity = @suitQuantity,
          jacket_quantity = @jacketQuantity,
          pant_quantity = @pantQuantity,
          vest_quantity = @vestQuantity,
          coat_quantity = @coatQuantity,
          alterations_json = @alterationsJson,
          request_suit_quantity = @requestSuitQuantity,
          request_jacket_quantity = @requestJacketQuantity,
          request_pant_quantity = @requestPantQuantity,
          request_vest_quantity = @requestVestQuantity,
          request_coat_quantity = @requestCoatQuantity,
          delivery_request_date = @deliveryRequestDate,
          delivery_request_note = @deliveryRequestNote,
          delivery_request_updated_at = @deliveryRequestUpdatedAt,
          registered_at = @registeredAt,
          status = @status,
          written_off_at = @writtenOffAt,
          returned_at = @returnedAt,
          return_note = @returnNote,
          return_suit_quantity = @returnSuitQuantity,
          return_jacket_quantity = @returnJacketQuantity,
          return_pant_quantity = @returnPantQuantity,
          return_vest_quantity = @returnVestQuantity,
          return_coat_quantity = @returnCoatQuantity,
          urgency = @urgency,
          partial_quantity = @partialQuantity,
          partial_date = @partialDate,
          partial_note = @partialNote,
          note = @note,
          updated_at = @updatedAt
      WHERE id = @id
    `);

    for (const item of input) {
      const code = item.code.trim();

      if (!code) {
        skipped.push("(空订单号)");
        continue;
      }

      const quantities = productValues(item);
      const returnQuantities = returnProductValues(item);
      const quantity = totalQuantity(quantities, item.quantity);
      const importedRequest = item.deliveryRequest
        ? {
            suitQuantity: Math.min(
              item.deliveryRequest.suitQuantity,
              quantities.suitQuantity,
            ),
            jacketQuantity: Math.min(
              item.deliveryRequest.jacketQuantity,
              quantities.jacketQuantity,
            ),
            pantQuantity: Math.min(
              item.deliveryRequest.pantQuantity,
              quantities.pantQuantity,
            ),
            vestQuantity: Math.min(
              item.deliveryRequest.vestQuantity,
              quantities.vestQuantity,
            ),
            coatQuantity: Math.min(
              item.deliveryRequest.coatQuantity,
              quantities.coatQuantity,
            ),
          }
        : null;
      const hasImportedRequest = Boolean(
        item.deliveryRequest &&
          ((importedRequest && deliveryQuantityTotal(importedRequest) > 0) ||
            item.deliveryRequest.note.trim()),
      );
      const sourceId = item.sourceId?.trim() || "";
      const currentById = sourceId
        ? (db
            .prepare("SELECT id, alterations_json FROM orders WHERE id = ? LIMIT 1")
            .get(sourceId) as { id: string; alterations_json: string | null } | undefined)
        : undefined;
      const businessMatches = !sourceId
        ? findOrdersByCompanyCode(db, item.companyName, code)
        : [];

      if (!sourceId && businessMatches.length > 1) {
        skipped.push(
          `${duplicateLabel(item.companyName, code)}：存在多笔同号订单，旧 CSV 无记录ID，已安全跳过`,
        );
        continue;
      }

      const current = currentById ?? businessMatches[0];
      // An old CSV has no breakdown. Keep any saved split on re-import.
      const alterations = item.alterations ?? parseAlterations(current?.alterations_json);
      if (alterations && !validAlterations(quantities, alterations)) {
        skipped.push(code + "：请核对修改数量和各品类合计");
        continue;
      }
      const existingDeliveryCount = current
        ? (
            db
              .prepare(
                "SELECT COUNT(*) AS count FROM order_deliveries WHERE order_id = ?",
              )
              .get(current.id) as { count: number }
          ).count
        : 0;
      const importedDelivery = item.initialDelivery
        ? {
            suitQuantity: Math.min(
              item.initialDelivery.suitQuantity,
              quantities.suitQuantity,
            ),
            jacketQuantity: Math.min(
              item.initialDelivery.jacketQuantity,
              quantities.jacketQuantity,
            ),
            pantQuantity: Math.min(
              item.initialDelivery.pantQuantity,
              quantities.pantQuantity,
            ),
            vestQuantity: Math.min(
              item.initialDelivery.vestQuantity,
              quantities.vestQuantity,
            ),
            coatQuantity: Math.min(
              item.initialDelivery.coatQuantity,
              quantities.coatQuantity,
            ),
          }
        : null;
      const importedCategorizedDeliveryTotal = importedDelivery
        ? deliveryQuantityTotal(importedDelivery)
        : 0;
      const importedUncategorizedQuantity =
        item.initialDelivery?.uncategorizedQuantity ?? 0;
      const importedDeliveryTotal =
        importedCategorizedDeliveryTotal + importedUncategorizedQuantity;
      const legacyDeliveryQuantity = item.initialDelivery
        ? 0
        : (item.partialQuantity ?? 0);
      const importedStatus =
        item.status === "WRITTEN_OFF" || item.status === "RETURNED"
          ? item.status
          : importedDeliveryTotal > 0 ||
              legacyDeliveryQuantity > 0 ||
              existingDeliveryCount > 0
            ? "PARTIAL"
            : item.status;
      const values = {
        id: (current?.id ?? sourceId) || randomUUID(),
        code,
        companyName: item.companyName || null,
        factoryName: item.factoryName || null,
        firstDelivery: item.firstDelivery || null,
        customerName: item.customerName || null,
        quantity,
        ...quantities,
        alterationsJson: alterations ? JSON.stringify(productValues(alterations)) : null,
        requestSuitQuantity: importedRequest?.suitQuantity ?? 0,
        requestJacketQuantity: importedRequest?.jacketQuantity ?? 0,
        requestPantQuantity: importedRequest?.pantQuantity ?? 0,
        requestVestQuantity: importedRequest?.vestQuantity ?? 0,
        requestCoatQuantity: importedRequest?.coatQuantity ?? 0,
        deliveryRequestDate: hasImportedRequest
          ? item.deliveryRequest!.requestedAt
          : null,
        deliveryRequestNote: hasImportedRequest
          ? item.deliveryRequest!.note || null
          : null,
        deliveryRequestUpdatedAt: hasImportedRequest ? now : null,
        registeredAt: item.registeredAt,
        status: importedStatus,
        writtenOffAt: item.status === "WRITTEN_OFF" ? item.writtenOffAt : null,
        returnedAt: item.status === "RETURNED" ? item.returnedAt : null,
        returnNote: item.returnNote || null,
        ...returnQuantities,
        urgency: item.urgency,
        partialQuantity: item.partialQuantity,
        partialDate: item.partialDate,
        partialNote: item.partialNote || null,
        note: item.note || null,
        createdAt: now,
        updatedAt: now,
      };

      if (current) {
        update.run(values);
        insertEvent(db, current.id, "UPDATED", `导入更新 ${code}`);
        updated += 1;
      } else {
        insert.run(values);
        insertEvent(db, values.id, "CREATED", `导入订单 ${code}`);
        created += 1;
      }

      if (existingDeliveryCount === 0 && importedDeliveryTotal > 0) {
        insertDelivery(
          db,
          {
            orderId: values.id,
            deliveredAt:
              item.initialDelivery?.deliveredAt ?? item.registeredAt,
            note: item.initialDelivery?.note ?? "CSV 导入累计先交",
            ...importedDelivery!,
          },
          {
            id: `import-delivery-${values.id}`,
            uncategorizedQuantity: importedUncategorizedQuantity,
            source: "IMPORTED",
          },
        );
        insertEvent(
          db,
          values.id,
          "FIRST_DELIVERY",
          `导入累计先交：${[
            deliverySummary(importedDelivery!),
            importedUncategorizedQuantity
              ? `未分细类${importedUncategorizedQuantity}`
              : "",
          ]
            .filter(Boolean)
            .join(" ")}`,
        );
      } else if (
        existingDeliveryCount === 0 &&
        legacyDeliveryQuantity > 0
      ) {
        insertDelivery(
          db,
          {
            orderId: values.id,
            deliveredAt: item.partialDate ?? item.registeredAt,
            note: item.partialNote,
            suitQuantity: 0,
            jacketQuantity: 0,
            pantQuantity: 0,
            vestQuantity: 0,
            coatQuantity: 0,
          },
          {
            id: `legacy-import-delivery-${values.id}`,
            uncategorizedQuantity: legacyDeliveryQuantity,
            source: "LEGACY",
          },
        );
      }
    }

    return { created, updated, skipped };
  })();
}

function importDeliveriesFromSqliteBackup(sourceDb: Database.Database) {
  if (!tableExists(sourceDb, "order_deliveries")) {
    return 0;
  }

  const rows = sourceDb
    .prepare(`
      SELECT d.*, o.code AS order_code, o.company_name AS order_company,
             o.registered_at AS order_registered_at
      FROM order_deliveries d
      INNER JOIN orders o ON o.id = d.order_id
      ORDER BY d.created_at
    `)
    .all() as Array<Record<string, unknown>>;
  const db = getDb();

  return db.transaction(() => {
    let imported = 0;

    for (const row of rows) {
      const code = textValue(row, "order_code");
      const companyName = textValue(row, "order_company");
      const sourceOrderId = textValue(row, "order_id");
      const targetById = sourceOrderId
        ? (db
            .prepare("SELECT id FROM orders WHERE id = ? LIMIT 1")
            .get(sourceOrderId) as { id: string } | undefined)
        : undefined;
      const businessMatches = targetById
        ? []
        : findOrdersByCompanyCode(db, companyName, code);
      const target =
        targetById ??
        (businessMatches.length === 1 ? businessMatches[0] : undefined);

      if (!target) {
        continue;
      }

      const quantities = {
        suitQuantity: positiveValue(row, "suit_quantity"),
        jacketQuantity: positiveValue(row, "jacket_quantity"),
        pantQuantity: positiveValue(row, "pant_quantity"),
        vestQuantity: positiveValue(row, "vest_quantity"),
        coatQuantity: positiveValue(row, "coat_quantity"),
      };
      const uncategorizedQuantity = positiveValue(
        row,
        "uncategorized_quantity",
      );

      if (
        deliveryQuantityTotal(quantities) <= 0 &&
        uncategorizedQuantity <= 0
      ) {
        continue;
      }

      const sourceId = textValue(row, "id", randomUUID());
      const sourceText = textValue(row, "source");
      const source =
        sourceText === "LEGACY"
          ? "LEGACY"
          : sourceText === "STRUCTURED"
            ? "STRUCTURED"
            : "IMPORTED";
      const result = db
        .prepare(`
          INSERT OR IGNORE INTO order_deliveries (
            id, order_id, delivered_at,
            suit_quantity, jacket_quantity, pant_quantity, vest_quantity, coat_quantity,
            uncategorized_quantity, note, source, created_at
          )
          VALUES (
            @id, @orderId, @deliveredAt,
            @suitQuantity, @jacketQuantity, @pantQuantity, @vestQuantity, @coatQuantity,
            @uncategorizedQuantity, @note, @source, @createdAt
          )
        `)
        .run({
          id: `sqlite-import-${target.id}-${sourceId}`,
          orderId: target.id,
          deliveredAt: cleanDate(
            textValue(row, "delivered_at"),
            cleanDate(textValue(row, "order_registered_at"), chinaToday()),
          ),
          ...quantities,
          uncategorizedQuantity,
          note: textValue(row, "note") || null,
          source,
          createdAt: textValue(row, "created_at", nowIso()),
        });

      if (result.changes > 0) {
        db.prepare(`
          UPDATE orders
          SET status = CASE
                WHEN status IN ('WRITTEN_OFF', 'RETURNED') THEN status
                ELSE 'PARTIAL'
              END,
              updated_at = @updatedAt
          WHERE id = @id
        `).run({ id: target.id, updatedAt: nowIso() });
        imported += 1;
      }
    }

    return imported;
  })();
}

export function importOrdersFromSqliteBackup(sourcePath: string) {
  const sourceDb = new Database(sourcePath, {
    fileMustExist: true,
    readonly: true,
  });

  try {
    if (!tableExists(sourceDb, "orders")) {
      return { created: 0, updated: 0, skipped: ["文件里没有 orders 表"] };
    }

    const columns = tableColumns(sourceDb, "orders");

    if (!columns.has("code")) {
      return { created: 0, updated: 0, skipped: ["orders 表里没有订单号字段"] };
    }

    const sourceHasDeliveryTable = tableExists(sourceDb, "order_deliveries");
    const orderBy = columns.has("created_at") ? " ORDER BY created_at" : "";
    const rows = sourceDb
      .prepare(`SELECT * FROM orders${orderBy}`)
      .all() as Array<Record<string, unknown>>;
    const importRows = rows.flatMap((row): ImportOrderInput[] => {
      const code = textValue(row, "code");

      if (!code) {
        return [];
      }

      const writtenOffAt = optionalDate(textValue(row, "written_off_at"));
      const returnedAt = optionalDate(textValue(row, "returned_at"));
      const status = sqliteImportStatus(row, writtenOffAt, returnedAt);
      const deliveryRequestQuantities = {
        suitQuantity: positiveValue(row, "request_suit_quantity"),
        jacketQuantity: positiveValue(row, "request_jacket_quantity"),
        pantQuantity: positiveValue(row, "request_pant_quantity"),
        vestQuantity: positiveValue(row, "request_vest_quantity"),
        coatQuantity: positiveValue(row, "request_coat_quantity"),
      };
      const deliveryRequestNote = textValue(row, "delivery_request_note");
      const hasDeliveryRequest =
        deliveryQuantityTotal(deliveryRequestQuantities) > 0 ||
        Boolean(deliveryRequestNote);

      return [
        {
          sourceId: textValue(row, "id") || undefined,
          code,
          codes: [code],
          companyName: textValue(row, "company_name"),
          factoryName: textValue(row, "factory_name"),
          firstDelivery: textValue(row, "first_delivery"),
          customerName: textValue(row, "customer_name"),
          quantity: positiveValue(row, "quantity", 1),
          alterations: parseAlterations(row.alterations_json),
          suitQuantity: positiveValue(row, "suit_quantity"),
          jacketQuantity: positiveValue(row, "jacket_quantity"),
          pantQuantity: positiveValue(row, "pant_quantity"),
          vestQuantity: positiveValue(row, "vest_quantity"),
          coatQuantity: positiveValue(row, "coat_quantity"),
          registeredAt: cleanDate(textValue(row, "registered_at"), chinaToday()),
          status,
          writtenOffAt,
          returnedAt,
          returnNote: textValue(row, "return_note"),
          returnSuitQuantity: positiveValue(row, "return_suit_quantity"),
          returnJacketQuantity: positiveValue(row, "return_jacket_quantity"),
          returnPantQuantity: positiveValue(row, "return_pant_quantity"),
          returnVestQuantity: positiveValue(row, "return_vest_quantity"),
          returnCoatQuantity: positiveValue(row, "return_coat_quantity"),
          urgency: toUrgency(textValue(row, "urgency")),
          partialQuantity: sourceHasDeliveryTable
            ? null
            : nullablePositiveValue(row, "partial_quantity"),
          partialDate: sourceHasDeliveryTable
            ? null
            : optionalDate(textValue(row, "partial_date")),
          partialNote: sourceHasDeliveryTable
            ? ""
            : textValue(row, "partial_note"),
          note: textValue(row, "note"),
          deliveryRequest: hasDeliveryRequest
            ? {
                requestedAt: cleanDate(
                  textValue(row, "delivery_request_date"),
                  cleanDate(textValue(row, "registered_at"), chinaToday()),
                ),
                note: deliveryRequestNote,
                ...deliveryRequestQuantities,
              }
            : null,
          initialDelivery: null,
        },
      ];
    });

    if (importRows.length === 0) {
      return { created: 0, updated: 0, skipped: ["没有找到可导入的订单号"] };
    }

    // Never attach deliveries to a row whose imported breakdown was rejected.
    return getDb().transaction(() => {
      const imported = importOrders(importRows);
      if (imported.skipped.length) {
        throw new Error("导入已撤销，请核对订单数据。" + imported.skipped[0]);
      }
      importDeliveriesFromSqliteBackup(sourceDb);
      return imported;
    })();
  } finally {
    sourceDb.close();
  }
}

export function updateOrder(input: UpdateOrderInput) {
  const db = getDb();
  const current = getOrder(input.id);

  if (!current) {
    return "missing" as const;
  }

  if (input.expectedUpdatedAt && current.updatedAt !== input.expectedUpdatedAt) {
    return "conflict" as const;
  }

  const now = nowIso();
  const quantities = productValues(input);
  const quantity = totalQuantity(quantities, input.quantity);
  const alterations = input.alterations ?? current.alterations;
  if (alterations && !validAlterations(quantities, alterations)) {
    return "invalid_alterations" as const;
  }
  const delivered = categorizedDeliveryTotals(current.deliveries);
  const belowDelivered = RETURN_QUANTITY_FIELDS.some(
    (item) => quantities[item.key] < delivered[item.key],
  );
  const belowRequested = RETURN_QUANTITY_FIELDS.some(
    (item) => quantities[item.key] < current.deliveryRequest[item.key],
  );

  if (
    belowDelivered ||
    quantity < totalDeliveredQuantity(current.deliveries)
  ) {
    return "below_delivered" as const;
  }

  if (belowRequested) {
    return "below_requested" as const;
  }

  const hasPartial = current.deliveries.length > 0;
  const status =
    current.status === "WRITTEN_OFF" || current.status === "RETURNED"
      ? current.status
      : hasPartial
        ? "PARTIAL"
        : "PENDING";

  const outcome = db.transaction(() => {
    const updateResult = db.prepare(`
      UPDATE orders
      SET company_name = @companyName,
          factory_name = @factoryName,
          quantity = @quantity,
          suit_quantity = @suitQuantity,
          jacket_quantity = @jacketQuantity,
          pant_quantity = @pantQuantity,
          vest_quantity = @vestQuantity,
          coat_quantity = @coatQuantity,
          alterations_json = @alterationsJson,
          registered_at = @registeredAt,
          status = @status,
          urgency = @urgency,
          note = @note,
          updated_at = @updatedAt
      WHERE id = @id
        AND (@expectedUpdatedAt IS NULL OR updated_at = @expectedUpdatedAt)
    `).run({
      id: input.id,
      expectedUpdatedAt: input.expectedUpdatedAt || null,
      companyName: input.companyName || null,
      factoryName: input.factoryName || null,
      quantity,
      ...quantities,
      alterationsJson: alterations ? JSON.stringify(productValues(alterations)) : null,
      registeredAt: input.registeredAt,
      status,
      urgency: input.urgency,
      note: input.note || null,
      updatedAt: now,
    });
    if (updateResult.changes === 0) {
      return "conflict" as const;
    }
    insertEvent(
      db,
      input.id,
      "UPDATED",
      "更新订单信息",
    );
    return "updated" as const;
  })();

  return outcome;
}

export function updateOrderDeliveryRequest(
  input: UpdateOrderDeliveryRequestInput,
) {
  const db = getDb();
  const current = getOrder(input.orderId);

  if (!current) {
    return "missing" as const;
  }

  if (current.status === "WRITTEN_OFF" || current.status === "RETURNED") {
    return "closed" as const;
  }

  const request = productValues(input);
  const requestTotal = deliveryQuantityTotal(request);
  const exceededLabels = RETURN_QUANTITY_FIELDS.filter(
    (item) => request[item.key] > current[item.key],
  ).map((item) => item.label);

  if (exceededLabels.length > 0) {
    return {
      status: "exceeds" as const,
      labels: exceededLabels,
    };
  }

  const hasRequest = requestTotal > 0 || Boolean(input.note.trim());
  const now = nowIso();

  db.transaction(() => {
    db.prepare(`
      UPDATE orders
      SET request_suit_quantity = @suitQuantity,
          request_jacket_quantity = @jacketQuantity,
          request_pant_quantity = @pantQuantity,
          request_vest_quantity = @vestQuantity,
          request_coat_quantity = @coatQuantity,
          delivery_request_date = @requestedAt,
          delivery_request_note = @note,
          delivery_request_updated_at = @requestUpdatedAt,
          updated_at = @updatedAt
      WHERE id = @orderId
    `).run({
      orderId: input.orderId,
      ...request,
      requestedAt: hasRequest ? input.requestedAt : null,
      note: hasRequest ? input.note || null : null,
      requestUpdatedAt: hasRequest ? now : null,
      updatedAt: now,
    });
    insertEvent(
      db,
      input.orderId,
      hasRequest ? "DELIVERY_REQUEST_UPDATED" : "DELIVERY_REQUEST_CLEARED",
      hasRequest
        ? `客户要求先交 ${input.requestedAt}：${[
            deliverySummary(request),
            input.note,
          ]
            .filter(Boolean)
            .join("；")}`
        : "清除客户先交要求",
    );
  })();

  return hasRequest ? ("updated" as const) : ("cleared" as const);
}

export function addOrderDelivery(input: AddOrderDeliveryInput) {
  const db = getDb();
  const current = getOrder(input.orderId);

  if (!current) {
    return "missing" as const;
  }

  if (current.status === "WRITTEN_OFF" || current.status === "RETURNED") {
    return "closed" as const;
  }

  const delivery = productValues(input);
  const deliveryTotal = deliveryQuantityTotal(delivery);

  if (deliveryTotal <= 0) {
    return "empty" as const;
  }

  const original = productValues(current);
  const originalCategoryTotal = calculateTotalQuantity(original);

  if (originalCategoryTotal <= 0) {
    return "missing_categories" as const;
  }

  const delivered = categorizedDeliveryTotals(current.deliveries);
  const exceededLabels = RETURN_QUANTITY_FIELDS.filter(
    (item) => delivery[item.key] > current[item.key] - delivered[item.key],
  ).map((item) => item.label);

  if (exceededLabels.length > 0) {
    return {
      status: "exceeds" as const,
      labels: exceededLabels,
    };
  }

  const remainingTotal = Math.max(
    totalQuantity(original, current.quantity) -
      totalDeliveredQuantity(current.deliveries),
    0,
  );

  if (deliveryTotal >= remainingTotal) {
    return "would_complete" as const;
  }

  db.transaction(() => {
    insertDelivery(db, input);
    db.prepare(`
      UPDATE orders
      SET status = 'PARTIAL', updated_at = @updatedAt
      WHERE id = @id
    `).run({ id: input.orderId, updatedAt: nowIso() });
    insertEvent(
      db,
      input.orderId,
      "FIRST_DELIVERY",
      `实际交货 ${input.deliveredAt}：${deliverySummary(delivery)}${
        input.note ? `；${input.note}` : ""
      }`,
    );
  })();

  return "added" as const;
}

export function removeOrderDelivery(orderId: string, deliveryId: string) {
  const db = getDb();
  const current = getOrder(orderId);

  if (!current) {
    return "missing" as const;
  }

  if (current.status === "WRITTEN_OFF" || current.status === "RETURNED") {
    return "closed" as const;
  }

  const row = db
    .prepare(
      "SELECT * FROM order_deliveries WHERE id = ? AND order_id = ? LIMIT 1",
    )
    .get(deliveryId, orderId) as OrderDeliveryRow | undefined;

  if (!row) {
    return "missing" as const;
  }

  const delivery = mapDelivery(row);

  if (delivery.source !== "STRUCTURED") {
    return "protected" as const;
  }

  db.transaction(() => {
    db.prepare("DELETE FROM order_deliveries WHERE id = ?").run(deliveryId);
    const remaining = db
      .prepare(
        "SELECT COUNT(*) AS count FROM order_deliveries WHERE order_id = ?",
      )
      .get(orderId) as { count: number };
    db.prepare(`
      UPDATE orders
      SET status = @status, updated_at = @updatedAt
      WHERE id = @id
    `).run({
      id: orderId,
      status: remaining.count > 0 ? "PARTIAL" : "PENDING",
      updatedAt: nowIso(),
    });
    insertEvent(
      db,
      orderId,
      "FIRST_DELIVERY_REMOVED",
      `撤销实际交货 ${delivery.deliveredAt}：${deliverySummary(delivery)}`,
    );
  })();

  return "removed" as const;
}

export function orderContentHash(db: Database.Database, id: string) {
  const clean = (row: Record<string, unknown>, ignored: string[]) =>
    Object.fromEntries(Object.keys(row).filter((key) => !ignored.includes(key)).sort()
      .map((key) => [key, row[key] ?? null]));
  const row = db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as
    Record<string, unknown> | undefined;
  if (!row) return null;
  // Preserve pre-upgrade deletion hashes for orders without a split.
  if (row.alterations_json == null) delete row.alterations_json;
  const deliveries = db.prepare(
    "SELECT * FROM order_deliveries WHERE order_id = ? ORDER BY delivered_at, created_at, id",
  ).all(id) as Array<Record<string, unknown>>;
  const events = db.prepare(
    "SELECT * FROM order_events WHERE order_id = ? ORDER BY created_at, id",
  ).all(id) as Array<Record<string, unknown>>;
  return createHash("sha256").update(JSON.stringify({
    order: clean(row, ["id", "created_at", "updated_at"]),
    deliveries: deliveries.map((item) => clean(item, ["order_id"])),
    events: events.map((item) => clean(item, ["order_id"])),
  })).digest("hex");
}

export function deleteOrder(id: string, expectedUpdatedAt?: string) {
  const db = getDb();
  const outcome = db.transaction(() => {
    const current = getOrder(id);
    if (!current) return "missing" as const;
    if (current.status === "WRITTEN_OFF" || current.status === "RETURNED") {
      return "closed" as const;
    }
    if (current.deliveries.length > 0 || current.status !== "PENDING") {
      return "has_activity" as const;
    }
    if (expectedUpdatedAt && current.updatedAt !== expectedUpdatedAt) {
      return "conflict" as const;
    }
    db.prepare(`INSERT INTO order_deletions
      (order_id, code, company_name, expected_updated_at, expected_hash, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      id, current.code, current.companyName, current.updatedAt, orderContentHash(db, id), nowIso(),
    );
    const removed = db.prepare("DELETE FROM orders WHERE id = ?").run(id);
    if (removed.changes !== 1) throw new Error("订单删除失败，请刷新后重试");
    return "deleted" as const;
  }).immediate();
  if (outcome === "deleted") scheduleLocalCloudSync();
  return outcome;
}

export function writeOffOrder(
  id: string,
  writtenOffAt: string,
  options: { replaceReturnedDate?: boolean } = {},
) {
  const db = getDb();
  const current = getOrder(id);

  if (!current) {
    return "missing" as const;
  }

  if (current.status === "WRITTEN_OFF") {
    return "already" as const;
  }

  const updated = db.transaction(() => {
    const replaceWrittenOffDate =
      options.replaceReturnedDate && current.status === "RETURNED" ? 1 : 0;
    const result = db.prepare(`
      UPDATE orders
      SET status = 'WRITTEN_OFF',
          written_off_at = CASE
            WHEN @replaceWrittenOffDate = 1 THEN @writtenOffAt
            ELSE COALESCE(written_off_at, @writtenOffAt)
          END,
          updated_at = @updatedAt
      WHERE id = @id
        AND status <> 'WRITTEN_OFF'
    `).run({
      id,
      replaceWrittenOffDate,
      writtenOffAt,
      updatedAt: nowIso(),
    });

    if (result.changes === 0) {
      return false;
    }

    if (current.status === "RETURNED") {
      insertEvent(db, id, "RETURN_RESOLVED", `完成返厂 ${writtenOffAt}`);
      return "resolved" as const;
    }

    insertEvent(db, id, "WRITTEN_OFF", `出货日期 ${writtenOffAt}`);
    return "updated" as const;
  })();

  return updated || ("already" as const);
}

export function markOrderReturned(input: ReturnOrderInput) {
  const db = getDb();
  const current = getOrder(input.id);

  if (!current) {
    return "missing" as const;
  }

  if (current.status !== "WRITTEN_OFF" && current.status !== "RETURNED") {
    return "not_written_off" as const;
  }

  if (returnQuantityTotal(input) <= 0) {
    return "empty" as const;
  }

  if (returnQuantityLimitMessage(input, current)) {
    return "exceeds_quantity" as const;
  }

  const now = nowIso();
  const returnQuantities = returnProductValues(input);
  const eventPrefix =
    current.status === "RETURNED" ? "更新返厂修改" : "返厂修改";

  db.transaction(() => {
    db.prepare(`
      UPDATE orders
      SET status = 'RETURNED',
          returned_at = @returnedAt,
          return_note = @returnNote,
          return_suit_quantity = @returnSuitQuantity,
          return_jacket_quantity = @returnJacketQuantity,
          return_pant_quantity = @returnPantQuantity,
          return_vest_quantity = @returnVestQuantity,
          return_coat_quantity = @returnCoatQuantity,
          updated_at = @updatedAt
      WHERE id = @id
    `).run({
      id: input.id,
      returnedAt: input.returnedAt,
      returnNote: input.returnNote || null,
      ...returnQuantities,
      updatedAt: now,
    });

    const quantityText = [
      input.returnSuitQuantity ? `套装${input.returnSuitQuantity}` : "",
      input.returnJacketQuantity ? `单衫${input.returnJacketQuantity}` : "",
      input.returnPantQuantity ? `单裤${input.returnPantQuantity}` : "",
      input.returnVestQuantity ? `马甲${input.returnVestQuantity}` : "",
      input.returnCoatQuantity ? `大衣${input.returnCoatQuantity}` : "",
    ]
      .filter(Boolean)
      .join("、");

    insertEvent(
      db,
      input.id,
      "RETURNED",
      `${eventPrefix} ${input.returnedAt}：${quantityText}${
        input.returnNote ? `；${input.returnNote}` : ""
      }`,
    );
  })();

  return "updated" as const;
}

export function undoWriteOffOrder(id: string) {
  const db = getDb();
  const current = getOrder(id);

  if (!current) {
    return false;
  }

  const hasPartial = current.deliveries.length > 0;

  db.transaction(() => {
    db.prepare(`
      UPDATE orders
      SET status = @status,
          written_off_at = NULL,
          updated_at = @updatedAt
      WHERE id = @id
    `).run({
      id,
      status: hasPartial ? "PARTIAL" : "PENDING",
      updatedAt: nowIso(),
    });
    insertEvent(db, id, "UNDO_WRITTEN_OFF", "撤销核销");
  })();

  return true;
}
