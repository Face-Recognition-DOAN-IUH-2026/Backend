import { AuthRequest } from '../middlewares/auth';
import { HttpError } from '../../../shared/error-handler';
import { getPatronAccessStatus } from '../clients/AccessServiceClient';
import { config } from '../config';

const DEFAULT_KIOSK_BORROW_ROLES = ['kiosk_borrow'];

/**
 * Xác định tài khoản có phải là role máy trạm tự mượn (`kiosk_borrow`, hoặc danh sách trong
 * `process.env.KIOSK_BORROW_ROLES`) hay không.
 */
export function isKioskBorrowRole(role?: string | null): boolean {
  const normalized = (role || '').trim().toLowerCase();
  if (!normalized) return false;
  const raw = process.env.KIOSK_BORROW_ROLES;
  const allowed = raw
    ? raw.split(',').map((r) => r.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_KIOSK_BORROW_ROLES;
  return allowed.includes(normalized);
}

/**
 * Bắt buộc người thao tác (Admin/Staff) phải đang được ghi nhận có mặt trong thư viện
 * (`currentStatus === 'inside'` qua cổng nhận diện khuôn mặt) trước khi thực hiện
 * tạo phiếu mượn hoặc trả sách trên cả Web và Mobile.
 *
 * Đối với tài khoản máy trạm (`kiosk_borrow`), bỏ qua kiểm tra hiện diện của chính máy;
 * thay vào đó route tạo phiếu mượn phải kiểm tra `inside === true` của độc giả.
 */
export async function assertOperatorInsideLibrary(req: AuthRequest): Promise<void> {
  if (isKioskBorrowRole(req.user?.role)) {
    return;
  }

  const operatorId = req.user?.id;
  if (!operatorId) {
    throw new HttpError(401, 'Không xác định được người thực hiện thao tác.');
  }

  const accessStatus = await getPatronAccessStatus(operatorId);
  if (!accessStatus.inside) {
    if (accessStatus.isExpired) {
      throw new HttpError(
        403,
        `Phiên vào thư viện của bạn đã hết hạn (${config.maxEntryHours}h). Vui lòng quét khuôn mặt lại tại cổng vào.`,
      );
    }
    throw new HttpError(
      403,
      'Bạn phải có mặt trong thư viện (quét khuôn mặt tại cổng vào) mới có thể thực hiện mượn/trả sách.',
    );
  }
}
