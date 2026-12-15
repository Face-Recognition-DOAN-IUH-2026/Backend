import { borrowClient, notificationClient, userClient } from '../clients/serviceClients';

/** Kiểm tra các lượt mượn sắp đến hạn trả (hỗ trợ nhắc sớm hơn cho bạn đọc có Điểm Uy Tín vùng Vàng/Đỏ) và gửi thông báo hàng loạt. */
export async function checkDueSoonBorrows(config: Record<string, any>): Promise<any> {
  const defaultDaysBefore = parseInt(config?.days_before) || 1;
  const earlyWindowDays = Math.max(defaultDaysBefore, parseInt(config?.early_reminder_days) || 3);
  const dueSoon = await borrowClient.getDueSoonBorrows(earlyWindowDays);

  if (!dueSoon || !Array.isArray(dueSoon) || dueSoon.length === 0) {
    return { checked: 0, notified: 0, message: 'No due-soon borrows' };
  }

  const eligibleRecords = dueSoon.filter((record: any) => {
    const dueDate = record.due_at || record.dueAt;
    if (!dueDate) return true;
    const daysLeft = Math.max(0, Math.ceil((new Date(dueDate).getTime() - Date.now()) / (1000 * 60 * 60 * 24)));
    const recordReminderWindow = Number(record.reminder_days_before) || defaultDaysBefore;
    return daysLeft <= Math.max(defaultDaysBefore, recordReminderWindow);
  });

  if (eligibleRecords.length === 0) {
    return { checked: dueSoon.length, notified: 0, message: 'No eligible due-soon borrows for current trust windows' };
  }

  const uniquePatronIds = [...new Set(
    eligibleRecords.map((r: any) => r.patron_id || r.patronId).filter(Boolean)
  )];

  let patronMap: Record<string, any> = {};
  if (uniquePatronIds.length > 0) {
    try {
      patronMap = await userClient.getUsers(uniquePatronIds);
    } catch (err) {
      console.error('[checkDueSoonBorrows] Failed to batch fetch patrons:', err);
    }
  }

  const notifications: Array<{ userId: string; type: string; title: string; body: string; data: Record<string, any> }> = [];

  for (const record of eligibleRecords) {
    const patronId = record.patron_id || record.patronId;
    if (!patronId) continue;

    const patron = patronMap[patronId];
    const patronName = patron?.fullName || 'Bạn';

    const bookTitle = record.title || record.book_title || record.book?.title || 'Sách';
    const dueDate = record.due_at || record.dueAt;
    const daysLeft = dueDate
      ? Math.max(0, Math.ceil((new Date(dueDate).getTime() - Date.now()) / (1000 * 60 * 60 * 24)))
      : 0;
    const isEarly = daysLeft > defaultDaysBefore;

    notifications.push({
      userId: patronId,
      type: 'due_soon_reminder',
      title: isEarly ? 'Nhắc nhở sớm: Sách sắp đến hạn trả' : 'Sách sắp đến hạn trả',
      body: `${patronName}, cuốn "${bookTitle}" sẽ hết hạn trả vào ngày ${dueDate ? new Date(dueDate).toLocaleDateString('vi-VN') : 'không xác định'} (còn ${daysLeft} ngày). Vui lòng trả sách đúng hạn để giữ Điểm Uy Tín tốt.`,
      data: {
        bookId: record.book_id || record.bookId,
        borrowRecordId: record.id,
        dueAt: dueDate,
        daysLeft,
        earlyReminder: isEarly,
      },
    });
  }

  if (notifications.length > 0) {
    await notificationClient.createBulkNotifications(notifications);
  }

  return { checked: dueSoon.length, notified: notifications.length };
}
