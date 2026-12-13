import { AuthRequest } from '../middlewares/auth';
import { HttpError } from '../../../shared/error-handler';
import { resolvePermissionsFromRedis } from '../../../shared/auth/permissions';
import { getPatronAccessStatus } from '../clients/AccessServiceClient';
import { config } from '../config';

/**
 * Xác định request có đến từ tài khoản đang được cấu hình chế độ máy trạm tự mượn
 * (`dashboardMode === 'kiosk_borrow'` trong per-user override trên Redis) hay không.
 */
export async function isKioskBorrowRequest(req: AuthRequest): Promise<boolean> {
  const operatorId = req.user?.id;
  const role = (req.user?.role || '').trim().toLowerCase();
  if (!operatorId || !role) return false;
  try {
    const effective = await resolvePermissionsFromRedis(operatorId, role);
    return effective?.dashboardMode === 'kiosk_borrow';
  } catch {
    return false;
  }
}

/**
 * Bắt buộc người thao tác (Admin/Staff) phải đang được ghi nhận có mặt trong thư viện
 * (`currentStatus === 'inside'` qua cổng nhận diện khuôn mặt) trước khi thực hiện
 * tạo phiếu mượn hoặc trả sách trên cả Web và Mobile.
 *
 * Đối với tài khoản được cấu hình `dashboardMode === 'kiosk_borrow'` (máy trạm),
 * bỏ qua kiểm tra hiện diện của chính máy; route tạo phiếu mượn sẽ bắt buộc kiểm tra
 * `inside === true` của độc giả.
 */
export async function assertOperatorInsideLibrary(req: AuthRequest): Promise<void> {
  const operatorId = req.user?.id;
  if (!operatorId) {
    throw new HttpError(401, 'Không xác định được người thực hiện thao tác.');
  }

  if (await isKioskBorrowRequest(req)) {
    return;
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
