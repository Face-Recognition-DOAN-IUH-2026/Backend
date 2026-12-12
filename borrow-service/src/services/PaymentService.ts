import crypto from 'crypto';
import { AppDataSource } from '../data-source';
import { PaymentOrder, PaymentOrderStatus, PaymentMethodType } from '../entities/PaymentOrder';
import { VietqrCallback } from '../entities/VietqrCallback';
import { BorrowRepository } from '../repositories/BorrowRepository';
import { BorrowRecord } from '../entities/BorrowRecord';
import { activateCardAutoFine } from '../clients/UserServiceClient';
import { publishEvent } from '../utils/eventPublisher';
import { generatePaymentRef } from '../utils/fineCalculator';
import { HttpError } from '../../../shared/error-handler';
import {
  CreatePaymentOrderResult,
  ReconcileReason,
  ReconcileSummary,
  SettlementResult,
  TERMINAL_ORDER_STATUSES,
  generateSepayQrData,
  generateVietQrData,
  isTerminalOrderStatus,
  partitionSettlementRecords,
  sumRecordAmount,
  verifyHmacSignature,
} from './payment/helpers';
import {
  listReconcileOrders as queryReconcileOrders,
  acknowledgeReconcile as ackReconcileOrder,
  ReconcileOrderListParams,
  ReconcileOrderListResult,
  AcknowledgeReconcileResult,
} from './payment/reconcile';

export {
  CreatePaymentOrderResult,
  ReconcileReason,
  ReconcileSummary,
  SettlementResult,
  TERMINAL_ORDER_STATUSES,
  generateSepayQrData,
  generateVietQrData,
  isTerminalOrderStatus,
  partitionSettlementRecords,
  sumRecordAmount,
  verifyHmacSignature,
};

export class PaymentService {
  private repo: BorrowRepository;

  /** Khởi tạo dịch vụ thanh toán với repository mượn/trả tùy chọn. */
  constructor(repo?: BorrowRepository) {
    this.repo = repo || new BorrowRepository();
  }

  private get orderRepo() {
    return AppDataSource.getRepository(PaymentOrder);
  }

  private get callbackRepo() {
    return AppDataSource.getRepository(VietqrCallback);
  }

  /** Tạo đơn thanh toán QR cho danh sách bản ghi nợ phạt của độc giả và lưu mã giao dịch kèm thời hạn 15 phút. */
  async createPaymentOrder(
    patronId: string,
    recordIds: string[],
    paymentMethod: PaymentMethodType = 'sepay',
  ): Promise<CreatePaymentOrderResult> {
    if (!recordIds || recordIds.length === 0) {
      throw new HttpError(400, 'Danh sách record_ids không được để trống');
    }

    const records = await this.repo.findFineRecordsByIds(recordIds);
    const missing = recordIds.filter((id) => !records.some((r) => r.id === id));
    if (missing.length > 0) {
      throw new HttpError(404, `Không tìm thấy bản ghi mượn: ${missing[0]}`);
    }

    // Check if any record belongs to another patron
    const foreignRecord = records.find((r) => r.patronId !== patronId);
    if (foreignRecord) {
      throw new HttpError(403, 'Bản ghi không thuộc về độc giả yêu cầu');
    }

    // Check if any record is already paid
    const alreadyPaid = records.find((r) => r.finePaid);
    if (alreadyPaid) {
      throw new HttpError(400, `Bản ghi ${alreadyPaid.id} đã được thanh toán`);
    }

    // Compute total debt
    let totalAmount = 0;
    for (const r of records) {
      totalAmount += (Number(r.fineAmount) || 0) + (Number(r.damageFee) || 0);
    }

    if (totalAmount <= 0) {
      throw new HttpError(400, 'Tổng số tiền phạt và bồi thường bằng 0, không cần thanh toán');
    }

    const orderCode = generatePaymentRef();
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 mins timeout

    const bankCode = process.env.SEPAY_BANK_CODE || 'MB';
    const accountNumber = process.env.SEPAY_ACCOUNT_NUMBER || '';
    const accountName = process.env.SEPAY_ACCOUNT_NAME || 'THU VIEN DAI HOC CONG NGHIEP TPHCM';
    const bankName = bankCode === 'MB' ? 'MB Bank (Ngân hàng Quân đội)' : bankCode;

    // Generate SePay QR with orderCode in the transfer description for automatic webhook reconciliation
    const sepayQr = generateSepayQrData(orderCode, totalAmount, bankCode, accountNumber, accountName);
    const qrUrl = sepayQr.qrUrl;
    const qrData = sepayQr.qrData;
    const vietqrOrderId: string | null = null;
    const vietqrQrLink: string | null = null;
    const transferContent = orderCode;

    const order = this.orderRepo.create({
      orderCode,
      patronId,
      amount: totalAmount,
      status: 'pending',
      paymentMethod,
      qrUrl,
      qrData,
      recordIds,
      expiresAt,
      vietqrOrderId,
      vietqrQrLink,
    });

    const saved = await this.orderRepo.save(order);

    return {
      id: saved.id,
      orderCode: saved.orderCode,
      patronId: saved.patronId,
      amount: Number(saved.amount),
      status: saved.status,
      paymentMethod: saved.paymentMethod,
      qrUrl: saved.qrUrl,
      qrData: saved.qrData,
      expiresAt: saved.expiresAt,
      recordIds: saved.recordIds,
      bankCode,
      bankName,
      accountNumber,
      accountName,
      transferContent,
    };
  }

  /** Truy vấn trạng thái đơn thanh toán theo mã đơn, tự động chuyển sang hết hạn nếu đã quá thời gian chờ. */
  async getOrderStatus(orderCode: string): Promise<{
    orderCode: string;
    status: PaymentOrderStatus;
    amount: number;
    paymentMethod: PaymentMethodType;
    paidAt: Date | null;
    expiresAt: Date;
    recordIds: string[];
    reconcile?: {
      reason: string | null;
      amount: number;
      requiresStaffAction: boolean;
    };
  }> {
    const order = await this.orderRepo.findOne({ where: { orderCode } });
    if (!order) {
      throw new HttpError(404, `Không tìm thấy đơn thanh toán với mã: ${orderCode}`);
    }

    // Auto-expire if pending and past expiration time
    if (order.status === 'pending' && new Date() > order.expiresAt) {
      order.status = 'expired';
      await this.orderRepo.save(order);
    }

    return {
      orderCode: order.orderCode,
      status: order.status,
      amount: Number(order.amount),
      paymentMethod: order.paymentMethod,
      paidAt: order.paidAt,
      expiresAt: order.expiresAt,
      recordIds: order.recordIds,
      ...(order.status === 'reconcile_needed'
        ? {
            reconcile: {
              reason: order.reconcileReason ?? null,
              amount: Number(order.reconcileAmount) || 0,
              requiresStaffAction: true,
            },
          }
        : {}),
    };
  }

  /** Tiếp nhận webhook từ cổng thanh toán, kiểm tra chữ ký HMAC, đối chiếu số tiền và tất toán đơn hàng. */
  async processWebhook(
    payload: any,
    signatureHeader?: string,
  ): Promise<SettlementResult> {
    const secretKey = process.env.PAYOS_CHECKSUM_KEY || process.env.PAYMENT_WEBHOOK_SECRET;
    const signature = signatureHeader || payload?.signature;
    if (secretKey) {
      if (!signature) {
        throw new HttpError(400, 'Thiếu chữ ký webhook (signature)');
      }
      const valid = verifyHmacSignature(payload, signature, secretKey);
      if (!valid) {
        throw new HttpError(400, 'Chữ ký webhook (signature) không hợp lệ');
      }
    }

    // Support PayOS / VietQR payload structures
    const orderCode = payload?.data?.description || payload?.orderCode || payload?.data?.orderCode;
    if (!orderCode) {
      throw new HttpError(400, 'Thiếu thông tin mã đơn hàng orderCode trong webhook');
    }

    const order = await this.orderRepo.findOne({ where: { orderCode } });
    if (!order) {
      throw new HttpError(404, `Không tìm thấy đơn hàng tương ứng với orderCode: ${orderCode}`);
    }

    if (isTerminalOrderStatus(order.status)) {
      return { success: true, orderCode: order.orderCode, alreadyCompleted: true, activatedPatrons: [] };
    }

    const paidAmount = Number(payload?.data?.amount ?? payload?.amount ?? order.amount);
    if (paidAmount < Number(order.amount)) {
      throw new HttpError(400, `Số tiền thanh toán (${paidAmount}) không đủ cho đơn (${order.amount})`);
    }

    const gatewayTransId = payload?.data?.reference || payload?.gatewayTransId || payload?.data?.paymentLinkId || null;
    return this.settleCompletedOrder(order, gatewayTransId, payload);
  }

  /**
   * Staff manual reconciliation: confirm that money for an order has actually
   * arrived in the bank account (checked against the bank statement), then
   * settle the debt exactly like a webhook would.
   * Accepts `pending` AND `expired` orders because transfers often arrive
   * after the 15-minute QR window.
   */
  async confirmManualReceipt(
    orderCode: string,
    confirmedBy: string,
    note?: string,
  ): Promise<SettlementResult> {
    const order = await this.orderRepo.findOne({ where: { orderCode } });
    if (!order) {
      throw new HttpError(404, `Không tìm thấy đơn hàng tương ứng với orderCode: ${orderCode}`);
    }

    if (
      order.status === 'completed' ||
      order.status === 'reconcile_needed' ||
      order.status === 'refunded'
    ) {
      return { success: true, orderCode: order.orderCode, alreadyCompleted: true, activatedPatrons: [] };
    }

    if (order.status !== 'pending' && order.status !== 'expired') {
      throw new HttpError(400, `Đơn ${orderCode} ở trạng thái ${order.status}, không thể xác nhận thu tiền`);
    }

    return this.settleCompletedOrder(order, `MANUAL:${confirmedBy}`, {
      manualConfirm: { by: confirmedBy, at: new Date().toISOString(), note: note || null },
    });
  }

  /**
   * Demo / Testing sandbox simulation: settle order immediately as if paid.
   */
  async simulatePayment(
    orderCode: string,
    operatorId = 'demo-tester',
  ): Promise<SettlementResult> {
    const order = await this.orderRepo.findOne({ where: { orderCode } });
    if (!order) {
      throw new HttpError(404, `Không tìm thấy đơn hàng tương ứng với orderCode: ${orderCode}`);
    }

    if (
      order.status === 'completed' ||
      order.status === 'reconcile_needed' ||
      order.status === 'refunded'
    ) {
      return { success: true, orderCode: order.orderCode, alreadyCompleted: true, activatedPatrons: [] };
    }

    return this.settleCompletedOrder(order, `SIMULATED:${Date.now()}`, {
      simulatedPayment: { by: operatorId, at: new Date().toISOString() },
    });
  }

  /**
   * List orders awaiting reconciliation (pending + expired), newest first.
   * Pending orders past their expiry are transitioned to expired on read.
   */
  async listReconcilableOrders(limit = 50): Promise<Array<{
    orderCode: string;
    patronId: string;
    amount: number;
    status: PaymentOrderStatus;
    paymentMethod: PaymentMethodType;
    recordIds: string[];
    expiresAt: Date;
    createdAt: Date;
  }>> {
    const orders = await this.orderRepo.find({
      where: [{ status: 'pending' }, { status: 'expired' }],
      order: { createdAt: 'DESC' },
      take: Math.min(Math.max(limit, 1), 100),
    });

    const now = new Date();
    const touched: PaymentOrder[] = [];
    for (const order of orders) {
      if (order.status === 'pending' && now > order.expiresAt) {
        order.status = 'expired';
        touched.push(order);
      }
    }
    if (touched.length > 0) {
      await this.orderRepo.save(touched);
    }

    return orders.map((order) => ({
      orderCode: order.orderCode,
      patronId: order.patronId,
      amount: Number(order.amount),
      status: order.status,
      paymentMethod: order.paymentMethod,
      recordIds: order.recordIds,
      expiresAt: order.expiresAt,
      createdAt: order.createdAt,
    }));
  }

  /**
   * SePay Webhook callback: handles automatic bank transfer notifications.
   * Matches transfer content / code to an unpaid PaymentOrder and settles the debt.
   */
  async processSepayWebhook(input: {
    id: number | string;
    gateway?: string;
    transactionDate?: string;
    accountNumber?: string;
    code?: string | null;
    content?: string;
    transferType?: 'in' | 'out' | string;
    transferAmount: number | string;
    accumulated?: number;
    subAccount?: string | null;
    referenceCode?: string;
    description?: string;
  }): Promise<{ orderCode: string; duplicate: boolean; ignored?: boolean; message?: string }> {
    const { id, accountNumber, transferType, transferAmount, referenceCode } = input;
    if (id === undefined || id === null) {
      throw new HttpError(400, 'Thiếu id giao dịch trong callback SePay');
    }

    const transactionId = `SEPAY_${id}`;
    const existing = await this.callbackRepo.findOne({ where: { transactionId } });
    if (existing) {
      return { orderCode: existing.orderCode ?? '', duplicate: true };
    }

    if (transferType && transferType !== 'in') {
      console.log(`[SePay] Giao dịch transferType=${transferType} không phải khoản tiền vào (in), bỏ qua`);
      return { orderCode: '', duplicate: true };
    }

    const expectedAccount = process.env.SEPAY_ACCOUNT_NUMBER;
    if (expectedAccount && accountNumber && accountNumber !== expectedAccount) {
      console.warn(`[SePay] TK nhận ${accountNumber} không khớp TK cấu hình (${expectedAccount})`);
    }

    const rawContent = [input.code, input.content, input.description].filter(Boolean).join(' ');
    const upperContent = rawContent.toUpperCase();
    const cleanContent = upperContent.replace(/[^A-Z0-9]/g, '');

    // Search matching order
    let order: PaymentOrder | null = null;

    // 1. Exact match by code
    if (input.code) {
      order = await this.orderRepo.findOne({ where: { orderCode: input.code } });
    }

    // 2. Search candidates among recent orders
    if (!order) {
      const candidates = await this.orderRepo.find({
        order: { createdAt: 'DESC' },
        take: 100,
      });

      order = candidates.find((o) => {
        if (o.orderCode) {
          const cleanCode = o.orderCode.toUpperCase().replace(/[^A-Z0-9]/g, '');
          if (upperContent.includes(o.orderCode.toUpperCase()) || cleanContent.includes(cleanCode)) {
            return true;
          }
        }
        if (o.vietqrOrderId) {
          const cleanOrderId = o.vietqrOrderId.toUpperCase();
          if (upperContent.includes(cleanOrderId) || cleanContent.includes(cleanOrderId)) {
            return true;
          }
        }
        return false;
      }) ?? null;
    }

    if (!order) {
      console.warn(`[SePay Callback] Không tìm thấy đơn hàng tương ứng với nội dung: "${rawContent}". Xác nhận 200 OK để SePay không gửi lại.`);
      return {
        orderCode: '',
        duplicate: false,
        ignored: true,
        message: `Đã tiếp nhận nhưng không tìm thấy đơn nợ tương ứng với nội dung "${rawContent}"`,
      };
    }

    const amount = Number(transferAmount);
    if (amount < Number(order.amount)) {
      throw new HttpError(400, `Số tiền chuyển ${amount} không đủ cho đơn ${order.amount} (${order.orderCode})`);
    }

    if (isTerminalOrderStatus(order.status)) {
      await this.recordVietqrCallback(transactionId, order.orderCode, amount, input);
      if (order.status !== 'refunded') {
        publishEvent('payment.reconcile_needed', {
          orderCode: order.orderCode,
          patronId: order.patronId,
          amount: amount || 0,
          reason: 'duplicate_transfer_after_settlement',
          alreadyPaidRecordIds: order.recordIds ?? [],
          source: 'sepay_webhook',
        });
      }
      return { orderCode: order.orderCode, duplicate: true };
    }

    await this.settleCompletedOrder(order, referenceCode || transactionId, { sepayCallback: input });
    await this.recordVietqrCallback(transactionId, order.orderCode, amount, input);
    return { orderCode: order.orderCode, duplicate: false };
  }

  /** Lưu bản ghi đối soát callback từ SePay/VietQR, bỏ qua nếu trùng mã giao dịch để đảm bảo tính lũy đẳng. */
  private async recordVietqrCallback(
    transactionId: string,
    orderCode: string,
    amount: number | string,
    payload: Record<string, any>,
  ): Promise<void> {
    try {
      await this.callbackRepo.save(this.callbackRepo.create({
        transactionId,
        orderCode,
        amount: Number(amount) || 0,
        payload,
      }));
    } catch (err: any) {
      // A duplicate insert (23505) just means a retried callback. Anything else
      // is a real write failure on money that has already been applied, so it
      // must be loud enough to find in the logs.
      if (err?.code === '23505') {
        console.warn('[processVietqrCallback] duplicate callback audit row skipped:', transactionId);
        return;
      }
      console.error(
        '[processVietqrCallback] failed to store callback audit row:',
        transactionId,
        err?.message,
      );
    }
  }

  /**
   * List orders that need manual reconciliation (default: `reconcile_needed`).
   * Newest first, paginated so the staff dashboard never pulls an unbounded set.
   */
  async listReconcileOrders(params: ReconcileOrderListParams = {}): Promise<ReconcileOrderListResult> {
    return queryReconcileOrders(this.orderRepo, params);
  }

  /**
   * Staff confirms the duplicate payment was refunded out-of-band (D4: the
   * refund itself stays a manual bank transfer; this only closes the ticket).
   */
  async acknowledgeReconcile(
    orderCode: string,
    staffId: string,
    note: string,
  ): Promise<AcknowledgeReconcileResult> {
    return ackReconcileOrder(this.orderRepo, orderCode, staffId, note);
  }

  /**
   * Mark an order paid and settle the fine records behind it.
   *
   * Idempotency rules (BLF-PAY-01):
   * - The order is re-read from the database first, so a caller holding a stale
   *   object cannot bypass the terminal-state guard.
   * - A record that is already `finePaid` is never mutated. Money that arrives
   *   for an already-settled debt is quarantined as `reconcile_needed` so staff
   *   can refund it (D4), instead of silently double-charging the patron.
   * - Records are written BEFORE the order is flipped to `completed`. If the
   *   process dies in between, the retry sees records stamped with this order's
   *   own `paymentRef` and recovers them without opening a false refund ticket.
   *   The opposite ordering could leave an order `completed` with unpaid
   *   records, which no retry would ever fix.
   *
   * Known residual gap (follow-up BLF-PAY-02): there is no row lock, so two
   * writers that both read `finePaid = false` before either commits can still
   * race. Closing that needs a conditional write at the database layer
   * (`UPDATE borrow_records ... WHERE id = ANY($1) AND fine_paid = false
   * RETURNING id`) and a real Postgres integration harness.
   */
  private async settleCompletedOrder(
    order: PaymentOrder,
    gatewayTransId: string | null,
    receiptPayload: Record<string, any>,
  ): Promise<SettlementResult> {
    const now = new Date();

    // Re-read: the caller may be holding an order loaded before a concurrent
    // settlement (counter payment, another webhook).
    const fresh = await this.orderRepo.findOne({ where: { orderCode: order.orderCode } });
    const current = fresh ?? order;

    if (isTerminalOrderStatus(current.status)) {
      return {
        success: true,
        orderCode: current.orderCode,
        alreadyCompleted: true,
        activatedPatrons: [],
      };
    }

    current.paidAt = now;
    current.gatewayTransId = gatewayTransId;
    current.webhookPayload = receiptPayload;

    const records = await this.repo.findFineRecordsByIds(current.recordIds);

    // Money arrived but there is nothing left to settle — the debt rows were
    // deleted or the order never carried any. Never mark this `completed`.
    if (records.length === 0) {
      return this.openReconcileTicket(current, {
        reason: 'records_missing',
        amount: Number(current.amount) || 0,
        alreadyPaidRecordIds: current.recordIds ?? [],
        settledRecordIds: [],
      }, now);
    }

    const { settleable, alreadyPaid } = partitionSettlementRecords(records);
    // Records stamped with THIS order's code were written by an earlier attempt
    // of the same order (crash before the order save). Recover them silently.
    const settledByThisOrder = alreadyPaid.filter((record) => record.paymentRef === current.orderCode);
    const settledElsewhere = alreadyPaid.filter((record) => record.paymentRef !== current.orderCode);
    const settledRecordIds = [...settledByThisOrder, ...settleable].map((record) => record.id);

    // Records first: a crash here leaves the order retryable, never "paid but
    // unsettled". A failure throws and the gateway retries.
    await this.writeSettledRecords(current, settleable, now);

    if (settledElsewhere.length > 0) {
      return this.quarantineDuplicatePayment(
        current,
        settleable,
        settledElsewhere,
        settledRecordIds,
        now,
      );
    }

    current.status = 'completed';
    current.settledRecordIds = settledRecordIds;
    current.alreadyPaidRecordIds = [];
    current.reconcileReason = null;
    current.reconcileAmount = null;
    await this.orderRepo.save(current);

    const activatedPatrons = await this.autoUnlockCard(current);

    publishEvent('payment.completed', {
      orderCode: current.orderCode,
      patronId: current.patronId,
      amount: Number(current.amount),
      recordIds: current.settledRecordIds,
      paidAt: now,
    });

    return {
      success: true,
      orderCode: current.orderCode,
      alreadyCompleted: false,
      activatedPatrons,
    };
  }

  /**
   * Money arrived for a debt that was (partly) already settled elsewhere.
   * The still-unpaid subset has already been settled by the caller; this opens
   * the refund ticket for the overlap.
   */
  private async quarantineDuplicatePayment(
    current: PaymentOrder,
    settleable: BorrowRecord[],
    settledElsewhere: BorrowRecord[],
    settledRecordIds: string[],
    now: Date,
  ): Promise<SettlementResult> {
    if (settleable.length > 0) {
      publishEvent('payment.completed', {
        orderCode: current.orderCode,
        patronId: current.patronId,
        amount: sumRecordAmount(settleable),
        recordIds: settleable.map((record) => record.id),
        paidAt: now,
        partial: true,
      });
    }

    return this.openReconcileTicket(current, {
      reason: settledRecordIds.length === 0 ? 'all_records_already_paid' : 'partial_already_paid',
      amount: sumRecordAmount(settledElsewhere),
      alreadyPaidRecordIds: settledElsewhere.map((record) => record.id),
      settledRecordIds,
    }, now);
  }

  /**
   * Persist a `reconcile_needed` order so staff can refund it (D4). Never
   * touches the records that were already paid elsewhere.
   */
  private async openReconcileTicket(
    current: PaymentOrder,
    ticket: {
      reason: ReconcileReason;
      amount: number;
      alreadyPaidRecordIds: string[];
      settledRecordIds: string[];
    },
    now: Date,
  ): Promise<SettlementResult> {
    current.status = 'reconcile_needed';
    current.reconcileReason = ticket.reason;
    current.reconcileAmount = ticket.amount;
    current.alreadyPaidRecordIds = ticket.alreadyPaidRecordIds;
    current.settledRecordIds = ticket.settledRecordIds;
    await this.orderRepo.save(current);

    publishEvent('payment.reconcile_needed', {
      orderCode: current.orderCode,
      patronId: current.patronId,
      amount: ticket.amount,
      reason: ticket.reason,
      alreadyPaidRecordIds: ticket.alreadyPaidRecordIds,
      paidAt: now,
    });

    const activatedPatrons = await this.autoUnlockCard(current);

    return {
      success: true,
      orderCode: current.orderCode,
      alreadyCompleted: false,
      activatedPatrons,
      reconcile: {
        reason: ticket.reason,
        amount: ticket.amount,
        alreadyPaidRecordIds: ticket.alreadyPaidRecordIds,
        settledRecordIds: ticket.settledRecordIds,
      },
    };
  }

  /**
   * Write the records this payment settles. Deliberately does NOT touch the
   * order: if this throws, the order keeps its previous status and the gateway
   * retry re-runs the whole settlement.
   */
  private async writeSettledRecords(
    order: PaymentOrder,
    records: BorrowRecord[],
    paidAt: Date,
  ): Promise<void> {
    if (records.length === 0) return;
    this.markRecordsPaid(records, order, paidAt);
    await this.repo.saveBorrowRecords(records);
  }

  /** Đánh dấu các bản ghi mượn sách là đã thanh toán kèm phương thức, mã đơn và thời điểm thanh toán. */
  private markRecordsPaid(
    records: BorrowRecord[],
    order: PaymentOrder,
    paidAt: Date,
  ): void {
    for (const record of records) {
      record.finePaid = true;
      record.paymentMethod = order.paymentMethod;
      record.paymentRef = order.orderCode;
      record.paidAt = paidAt;
    }
  }

  /**
   * Auto-unlock the patron card when the settlement cleared their last debt.
   * Best-effort: a user-service outage must not fail the settlement.
   */
  private async autoUnlockCard(order: PaymentOrder): Promise<string[]> {
    const activatedPatrons: string[] = [];
    try {
      const hasDebt = await this.repo.hasUnpaidFinesForPatron(order.patronId);
      if (!hasDebt) {
        await activateCardAutoFine(order.patronId);
        activatedPatrons.push(order.patronId);
      }
    } catch (err: any) {
      console.warn('[settleCompletedOrder] card auto-activate best-effort failed:', err?.message);
    }
    return activatedPatrons;
  }
}
