import { AuthRequest } from '../middlewares/auth';
import { HttpError } from '../../../shared/error-handler';
import { getPatronAccessStatus } from '../clients/AccessServiceClient';
import { config } from '../config';

/**
 * Bắt buộc người thao tác (Admin/Staff) phải đang được ghi nhận có mặt trong thư viện
 * (`currentStatus === 'inside'` qua cổng nhận diện khuôn mặt) trước khi thực hiện
 * tạo phiếu mượn hoặc trả sách trên cả Web và Mobile.
 */
export async function assertOperatorInsideLibrary(req: AuthRequest): Promise<void> {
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
