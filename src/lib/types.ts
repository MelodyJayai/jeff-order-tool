export const ORDER_STATUSES = [
  "PENDING",
  "PARTIAL",
  "RETURNED",
  "WRITTEN_OFF",
] as const;
export const URGENCY_LEVELS = ["NORMAL", "URGENT", "VERY_URGENT"] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type UrgencyLevel = (typeof URGENCY_LEVELS)[number];

export type OrderEventType =
  | "CREATED"
  | "UPDATED"
  | "DELIVERY_REQUEST_UPDATED"
  | "DELIVERY_REQUEST_CLEARED"
  | "PARTIAL"
  | "FIRST_DELIVERY"
  | "FIRST_DELIVERY_REMOVED"
  | "RETURNED"
  | "WRITTEN_OFF"
  | "RETURN_RESOLVED"
  | "UNDO_WRITTEN_OFF";

export type OrderRecord = {
  alterations?: DeliveryQuantities | null;
  id: string;
  code: string;
  companyName: string;
  factoryName: string;
  firstDelivery: string;
  customerName: string;
  quantity: number;
  suitQuantity: number;
  jacketQuantity: number;
  pantQuantity: number;
  vestQuantity: number;
  coatQuantity: number;
  returnSuitQuantity: number;
  returnJacketQuantity: number;
  returnPantQuantity: number;
  returnVestQuantity: number;
  returnCoatQuantity: number;
  registeredAt: string;
  status: OrderStatus;
  writtenOffAt: string | null;
  returnedAt: string | null;
  returnNote: string;
  urgency: UrgencyLevel;
  partialQuantity: number | null;
  partialDate: string | null;
  partialNote: string;
  note: string;
  deliveryRequest: OrderDeliveryRequest;
  deliveries: OrderDeliveryRecord[];
  createdAt: string;
  updatedAt: string;
};

export type DeliveryQuantities = {
  suitQuantity: number;
  jacketQuantity: number;
  pantQuantity: number;
  vestQuantity: number;
  coatQuantity: number;
};

export type OrderDeliveryRequest = DeliveryQuantities & {
  requestedAt: string | null;
  note: string;
  updatedAt: string | null;
};

export type UpdateOrderDeliveryRequestInput = DeliveryQuantities & {
  orderId: string;
  requestedAt: string;
  note: string;
};

export type InitialOrderDeliveryRequestInput = DeliveryQuantities & {
  requestedAt: string;
  note: string;
};

export type OrderDeliveryRecord = DeliveryQuantities & {
  id: string;
  orderId: string;
  deliveredAt: string;
  uncategorizedQuantity: number;
  note: string;
  source: "STRUCTURED" | "LEGACY" | "IMPORTED";
  createdAt: string;
};

export type AddOrderDeliveryInput = DeliveryQuantities & {
  orderId: string;
  deliveredAt: string;
  note: string;
};

export type InitialOrderDeliveryInput = DeliveryQuantities & {
  deliveredAt: string;
  uncategorizedQuantity: number;
  note: string;
};

export type OrderEventRecord = {
  id: string;
  orderId: string;
  orderCode: string;
  type: OrderEventType;
  detail: string;
  createdAt: string;
};

export type MonthlyOrderStatistics = {
  month: string;
  orderCount: number;
  quantity: number;
  pendingOrders: number;
  pendingQuantity: number;
  partialOrders: number;
  partialQuantity: number;
  returnedOrders: number;
  returnedQuantity: number;
  writtenOffOrders: number;
  writtenOffQuantity: number;
};

export type CreateOrdersInput = {
  alterations?: DeliveryQuantities | null;
  submissionKey?: string;
  codes: string[];
  companyName: string;
  factoryName: string;
  firstDelivery: string;
  customerName: string;
  quantity: number;
  suitQuantity: number;
  jacketQuantity: number;
  pantQuantity: number;
  vestQuantity: number;
  coatQuantity: number;
  registeredAt: string;
  urgency: UrgencyLevel;
  note: string;
  deliveryRequest: InitialOrderDeliveryRequestInput | null;
  initialDelivery: InitialOrderDeliveryInput | null;
};

export type ImportOrderInput = CreateOrdersInput & {
  sourceId?: string;
  code: string;
  status: OrderStatus;
  writtenOffAt: string | null;
  returnedAt: string | null;
  returnNote: string;
  returnSuitQuantity: number;
  returnJacketQuantity: number;
  returnPantQuantity: number;
  returnVestQuantity: number;
  returnCoatQuantity: number;
  partialQuantity: number | null;
  partialDate: string | null;
  partialNote: string;
};

export type UpdateOrderInput = {
  alterations?: DeliveryQuantities | null;
  id: string;
  expectedUpdatedAt?: string;
  companyName: string;
  factoryName: string;
  quantity: number;
  suitQuantity: number;
  jacketQuantity: number;
  pantQuantity: number;
  vestQuantity: number;
  coatQuantity: number;
  registeredAt: string;
  urgency: UrgencyLevel;
  note: string;
};

export type ReturnOrderInput = {
  id: string;
  returnedAt: string;
  returnNote: string;
  returnSuitQuantity: number;
  returnJacketQuantity: number;
  returnPantQuantity: number;
  returnVestQuantity: number;
  returnCoatQuantity: number;
};

export type ActionResult = {
  ok: boolean;
  message: string;
  skipped?: string[];
  requiresDuplicateConfirmation?: boolean;
};

export type ImportOrdersResult = {
  created: number;
  updated: number;
  skipped: string[];
};

export const statusLabels: Record<OrderStatus, string> = {
  PENDING: "待核销",
  PARTIAL: "已先交",
  RETURNED: "返厂修改",
  WRITTEN_OFF: "已核销",
};

export const urgencyLabels: Record<UrgencyLevel, string> = {
  NORMAL: "普通",
  URGENT: "比较急",
  VERY_URGENT: "特急",
};
