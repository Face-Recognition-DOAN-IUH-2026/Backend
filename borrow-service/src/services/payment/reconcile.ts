import { Repository } from 'typeorm';
import { PaymentOrder, PaymentOrderStatus, PaymentMethodType } from '../../entities/PaymentOrder';
import { HttpError } from '../../../../shared/error-handler';
import { publishEvent } from '../../utils/eventPublisher';

export interface ReconcileOrderListParams {
  status?: PaymentOrderStatus;
  page?: number;
  pageSize?: number;
}

export interface ReconcileOrderListItem {
  orderCode: string;
  patronId: string;
  amount: number;
  status: PaymentOrderStatus;
  paymentMethod: PaymentMethodType;
  recordIds: string[];
  reconcileReason: string | null;
  reconcileAmount: number | null;
  alreadyPaidRecordIds: string[];
  settledRecordIds: string[];
  paidAt: Date | null;
  reconcileAckBy: string | null;
  reconcileAckAt: Date | null;
  createdAt: Date;
}

export interface ReconcileOrderListResult {
  items: ReconcileOrderListItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface AcknowledgeReconcileResult {
  orderCode: string;
  status: PaymentOrderStatus;
  alreadyAcknowledged: boolean;
  reconcileAckBy: string | null;
  reconcileAckAt: Date | null;
}

/**
 * List orders that need manual reconciliation (default: `reconcile_needed`).
 * Newest first, paginated so the staff dashboard never pulls an unbounded set.
 */
export async function listReconcileOrders(
  orderRepo: Repository<PaymentOrder>,
  params: ReconcileOrderListParams = {},
): Promise<ReconcileOrderListResult> {
  const page = Math.max(params.page ?? 1, 1);
  const pageSize = Math.min(Math.max(params.pageSize ?? 20, 1), 100);
  const status = params.status ?? 'reconcile_needed';

  const [orders, total] = await orderRepo.findAndCount({
    where: { status },
    order: { createdAt: 'DESC' },
    skip: (page - 1) * pageSize,
    take: pageSize,
  });

  return {
    items: orders.map((order) => ({
      orderCode: order.orderCode,
      patronId: order.patronId,
      amount: Number(order.amount),
      status: order.status,
      paymentMethod: order.paymentMethod,
      recordIds: order.recordIds ?? [],
      reconcileReason: order.reconcileReason ?? null,
      reconcileAmount:
        order.reconcileAmount === null || order.reconcileAmount === undefined
          ? null
          : Number(order.reconcileAmount),
      alreadyPaidRecordIds: order.alreadyPaidRecordIds ?? [],
      settledRecordIds: order.settledRecordIds ?? [],
      paidAt: order.paidAt,
      reconcileAckBy: order.reconcileAckBy ?? null,
      reconcileAckAt: order.reconcileAckAt ?? null,
      createdAt: order.createdAt,
    })),
    total,
    page,
    pageSize,
  };
}

/**
 * Staff confirms the duplicate payment was refunded out-of-band (D4: the
 * refund itself stays a manual bank transfer; this only closes the ticket).
 */
export async function acknowledgeReconcile(
  orderRepo: Repository<PaymentOrder>,
  orderCode: string,
  staffId: string,
  note: string,
): Promise<AcknowledgeReconcileResult> {
  const order = await orderRepo.findOne({ where: { orderCode } });
  if (!order) {
    throw new HttpError(404, `Không tìm thấy đơn thanh toán với mã: ${orderCode}`);
  }

  if (order.status === 'refunded') {
    return {
      orderCode: order.orderCode,
      status: order.status,
      alreadyAcknowledged: true,
      reconcileAckBy: order.reconcileAckBy ?? null,
      reconcileAckAt: order.reconcileAckAt ?? null,
    };
  }

  if (order.status !== 'reconcile_needed') {
    throw new HttpError(
      409,
      `Đơn ${orderCode} ở trạng thái ${order.status}, không cần đối soát`,
      'ORDER_NOT_IN_RECONCILE',
    );
  }

  const acknowledgedAt = new Date();
  order.status = 'refunded';
  order.reconcileAckBy = staffId;
  order.reconcileAckNote = note;
  order.reconcileAckAt = acknowledgedAt;
  await orderRepo.save(order);

  publishEvent('payment.refund_acknowledged', {
    orderCode: order.orderCode,
    patronId: order.patronId,
    amount: Number(order.reconcileAmount) || 0,
    acknowledgedBy: staffId,
    acknowledgedAt,
  });

  return {
    orderCode: order.orderCode,
    status: order.status,
    alreadyAcknowledged: false,
    reconcileAckBy: staffId,
    reconcileAckAt: acknowledgedAt,
  };
}
