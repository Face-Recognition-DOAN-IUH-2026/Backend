import crypto from 'crypto';
import type { PaymentOrderStatus, PaymentMethodType } from '../../entities/PaymentOrder';

export interface CreatePaymentOrderResult {
  id: string;
  orderCode: string;
  patronId: string;
  amount: number;
  status: PaymentOrderStatus;
  paymentMethod: PaymentMethodType;
  qrUrl: string | null;
  qrData: string | null;
  expiresAt: Date;
  recordIds: string[];
  bankCode?: string;
  bankName?: string;
  accountNumber?: string;
  accountName?: string;
  transferContent?: string;
}

/** Tạo đường dẫn ảnh QR VietQR và chuỗi dữ liệu thanh toán cho đơn thu phạt. */
export function generateVietQrData(
  orderCode: string,
  amount: number,
  bankCode = process.env.VIETQR_BANK_CODE || 'MB',
  accountNumber = process.env.VIETQR_ACCOUNT_NUMBER || process.env.SEPAY_ACCOUNT_NUMBER || '',
  accountName = process.env.VIETQR_ACCOUNT_NAME || process.env.SEPAY_ACCOUNT_NAME || 'THU VIEN DAI HOC CONG NGHIEP TPHCM',
): { qrUrl: string; qrData: string } {
  const qrUrl = `https://img.vietqr.io/image/${bankCode}-${accountNumber}-compact2.png?amount=${amount}&addInfo=${encodeURIComponent(orderCode)}&accountName=${encodeURIComponent(accountName)}`;
  const qrData = `vietqr://pay?bank=${bankCode}&acc=${accountNumber}&amount=${amount}&msg=${encodeURIComponent(orderCode)}`;
  return { qrUrl, qrData };
}

/** Tạo đường dẫn ảnh QR SePay (Napas 247) và chuỗi dữ liệu thanh toán cho đơn thu phạt. */
export function generateSepayQrData(
  orderCode: string,
  amount: number,
  bankCode = process.env.SEPAY_BANK_CODE || 'MB',
  accountNumber = process.env.SEPAY_ACCOUNT_NUMBER || '',
  accountName = process.env.SEPAY_ACCOUNT_NAME || 'THU VIEN DAI HOC CONG NGHIEP TPHCM',
): { qrUrl: string; qrData: string } {
  const qrUrl = `https://qr.sepay.vn/img?acc=${accountNumber}&bank=${bankCode}&amount=${amount}&des=${encodeURIComponent(orderCode)}&template=compact`;
  const qrData = `vietqr://pay?bank=${bankCode}&acc=${accountNumber}&amount=${amount}&msg=${encodeURIComponent(orderCode)}`;
  return { qrUrl, qrData };
}

/** Xác thực chữ ký HMAC-SHA256 của payload webhook thanh toán bằng phép so sánh an toàn theo thời gian. */
export function verifyHmacSignature(payload: any, signature: string, secretKey: string): boolean {
  try {
    const checkAgainst = (data: any) => {
      const rawData = typeof data === 'string' ? data : JSON.stringify(data);
      const expected = crypto.createHmac('sha256', secretKey).update(rawData).digest('hex');
      const sigBuf = Buffer.from(signature, 'hex');
      const expBuf = Buffer.from(expected, 'hex');
      if (sigBuf.length !== expBuf.length) return false;
      return crypto.timingSafeEqual(sigBuf, expBuf);
    };

    if (checkAgainst(payload)) return true;

    if (typeof payload === 'object' && payload !== null && 'signature' in payload) {
      const { signature: _sig, ...rest } = payload;
      if (checkAgainst(rest)) return true;
      if (payload.data && checkAgainst(payload.data)) return true;
    }

    return false;
  } catch {
    return false;
  }
}

export const TERMINAL_ORDER_STATUSES: PaymentOrderStatus[] = [
  'completed',
  'reconcile_needed',
  'refunded',
  'cancelled',
];

/** Kiểm tra trạng thái đơn thanh toán đã ở trạng thái kết thúc (không thể tất toán lại) hay chưa. */
export function isTerminalOrderStatus(status: PaymentOrderStatus): boolean {
  return TERMINAL_ORDER_STATUSES.includes(status);
}

export type ReconcileReason =
  | 'all_records_already_paid'
  | 'partial_already_paid'
  | 'duplicate_transfer_after_settlement'
  | 'records_missing';

export interface ReconcileSummary {
  reason: ReconcileReason;
  amount: number;
  alreadyPaidRecordIds: string[];
  settledRecordIds: string[];
}

export interface SettlementResult {
  success: boolean;
  orderCode: string;
  alreadyCompleted: boolean;
  activatedPatrons: string[];
  reconcile?: ReconcileSummary;
}

/**
 * Split the records referenced by an order into the ones this payment may
 * settle and the ones that were already settled elsewhere (counter cash,
 * another gateway). Splitting — instead of blindly overwriting — is what makes
 * settlement non-destructive.
 */
export function partitionSettlementRecords<T extends { finePaid: boolean }>(
  records: T[],
): { settleable: T[]; alreadyPaid: T[] } {
  const settleable: T[] = [];
  const alreadyPaid: T[] = [];
  for (const record of records) {
    (record.finePaid ? alreadyPaid : settleable).push(record);
  }
  return { settleable, alreadyPaid };
}

/** Tính tổng tiền phạt quá hạn và phí bồi thường hư hỏng của danh sách bản ghi mượn. */
export function sumRecordAmount(
  records: Array<{ fineAmount?: number | string | null; damageFee?: number | string | null }>,
): number {
  return records.reduce(
    (total, record) =>
      total + (Number(record.fineAmount) || 0) + (Number(record.damageFee) || 0),
    0,
  );
}
