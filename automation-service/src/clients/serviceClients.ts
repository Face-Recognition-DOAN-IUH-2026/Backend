import { config } from '../config';
import { amqpClient } from './AmqpClient';
import { getServiceToken } from '../../../shared/auth';
import { CircuitBreaker } from '../../../shared/utils/circuitBreaker';
import { retryWithBackoff } from '../../../shared/utils/retryWithBackoff';

interface RequestOptions {
  method?: string;
  body?: any;
  timeout?: number;
}

const circuits = new Map<string, CircuitBreaker>();

/** Lấy thông tin circuit (serviceClients). */
function getCircuit(serviceName: string): CircuitBreaker {
  if (!circuits.has(serviceName)) {
    circuits.set(serviceName, new CircuitBreaker(5, 60_000));
  }
  return circuits.get(serviceName)!;
}

/** Xử lý tác vụ service name from url (serviceClients). */
function serviceNameFromUrl(url: string): string {
  const match = url.match(/https?:\/\/([^.]+)/);
  return match ? match[1] : 'unknown';
}

/** Xử lý tác vụ request (serviceClients). */
async function request(url: string, options: RequestOptions = {}): Promise<any> {
  const { method = 'GET', body, timeout = 5000 } = options;

  const serviceName = serviceNameFromUrl(url);
  const circuit = getCircuit(serviceName);

  if (!circuit.canRequest()) {
    throw new Error(`Circuit breaker open for ${serviceName}`);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getServiceToken('automation-service', config.jwtSecret)}`,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.status >= 500) {
      circuit.recordFailure();
      throw new Error(`HTTP ${res.status}: downstream service error`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${text}`);
    }
    circuit.recordSuccess();
    return res.json();
  } catch (error) {
    clearTimeout(timer);
    if (error instanceof TypeError || (error as any)?.name === 'AbortError') {
      circuit.recordFailure();
    }
    throw error;
  }
}

export const notificationClient = {
  /** Tạo mới notification (serviceClients). */
  async createNotification(input: {
    userId: string;
    type: string;
    title: string;
    body: string;
    data?: Record<string, any>;
  }) {
    try {
      const published = await amqpClient.publish('notification.send', {
        emailType: 'push',
        userId: input.userId,
        type: input.type,
        title: input.title,
        body: input.body,
        data: input.data || {},
      });
      if (published) {
        return { success: true, via: 'rabbitmq' };
      }
    } catch (err: any) {
      console.error('[AMQP] RabbitMQ publish failed, falling back to HTTP sync:', err.message);
    }

    return request(`${config.services.notificationService}/internal/`, {
      method: 'POST',
      body: input,
    });
  },

  /** Tạo mới bulk notifications (serviceClients). */
  async createBulkNotifications(
    notifications: Array<{
      userId: string;
      type: string;
      title: string;
      body: string;
      data?: Record<string, any>;
    }>
  ) {
    try {
      const results = await Promise.allSettled(
        notifications.map(input =>
          amqpClient.publish('notification.send', {
            emailType: 'push',
            userId: input.userId,
            type: input.type,
            title: input.title,
            body: input.body,
            data: input.data || {},
          })
        )
      );
      const publishedCount = results.filter(r => r.status === 'fulfilled' && r.value).length;
      if (publishedCount > 0) {
        return { success: true, via: 'rabbitmq', count: publishedCount };
      }
    } catch (err: any) {
      console.error('[AMQP] RabbitMQ bulk publish failed, falling back to HTTP sync:', err.message);
    }

    return request(`${config.services.notificationService}/internal/bulk`, {
      method: 'POST',
      body: { notifications },
    });
  },
};

export const borrowClient = {
  /** Lấy thông tin overdue borrows (serviceClients). */
  async getOverdueBorrows() {
    return request(`${config.services.borrowService}/borrow/internal/overdue`);
  },

  /** Lấy thông tin due soon borrows (serviceClients). */
  async getDueSoonBorrows(daysBefore = 3) {
    return request(`${config.services.borrowService}/borrow/internal/due-soon?days_before=${daysBefore}`);
  },

  /** Lấy thông tin active borrowers (serviceClients). */
  async getActiveBorrowers() {
    return request(`${config.services.borrowService}/borrow/internal/active-borrowers`);
  },

  /** Lấy thông tin books (serviceClients). */
  async getBooks(skip = 0, limit = 100) {
    return request(`${config.services.borrowService}/borrow/books?skip=${skip}&limit=${limit}`);
  },

  /** Lấy thông tin expired waitlist (serviceClients). */
  async getExpiredWaitlist(hours: number) {
    return request(`${config.services.borrowService}/borrow/internal/waitlist/expired?hours=${hours}`);
  },

  /** Xử lý tác vụ advance waitlist (serviceClients). */
  async advanceWaitlist(id: string) {
    return request(`${config.services.borrowService}/borrow/internal/waitlist/advance/${id}`, {
      method: 'POST',
    });
  },

  /** Lấy thông tin waitlist by book (serviceClients). */
  async getWaitlistByBook(bookId: string) {
    return request(`${config.services.borrowService}/borrow/internal/book/${bookId}/waitlist`);
  },

  /** Xử lý tác vụ batch notify waitlist (serviceClients). */
  async batchNotifyWaitlist(ids: string[]) {
    return request(`${config.services.borrowService}/borrow/internal/waitlist/batch-notify`, {
      method: 'PATCH',
      body: { ids },
    });
  },
};

export const scheduleClient = {
  /** Lấy thông tin today assignments (serviceClients). */
  async getTodayAssignments() {
    return request(`${config.services.scheduleService}/internal/today`);
  },

  /** Lấy thông tin upcoming assignments (serviceClients). */
  async getUpcomingAssignments(from: string, to: string) {
    return request(`${config.services.scheduleService}/internal/upcoming?from=${from}&to=${to}`);
  },

  /** Lấy thông tin attendance (serviceClients). */
  async getAttendance(scheduleId: string) {
    return request(`${config.services.scheduleService}/schedules/assignments/${scheduleId}/attendance`);
  },

  /** Xử lý tác vụ auto checkout (serviceClients). */
  async autoCheckout(timeout = 30000) {
    return request(`${config.services.scheduleService}/schedules/internal/auto-checkout`, {
      method: 'POST',
      timeout,
    });
  },
};

export const accessClient = {
  /** Lấy thông tin stats (serviceClients). */
  async getStats() {
    return request(`${config.services.accessService}/internal/access/stats`);
  },

  /** Lấy thông tin active patrons (serviceClients). */
  async getActivePatrons() {
    return request(`${config.services.accessService}/internal/access/active`);
  },

  /** Lấy thông tin access logs (serviceClients). */
  async getAccessLogs(dateFrom: string, limit = 200) {
    return request(`${config.services.accessService}/access/logs?dateFrom=${dateFrom}&limit=${limit}`);
  },

  /** Xử lý tác vụ force exit patron (serviceClients). */
  async forceExitPatron(patronId: string) {
    return request(`${config.services.accessService}/internal/access/force-exit`, {
      method: 'POST',
      body: { patron_id: patronId },
    });
  },

  /** Dọn dẹp expired pending (serviceClients). */
  async cleanupExpiredPending(seconds: number = 30) {
    return request(`${config.services.accessService}/internal/access/cleanup-expired-pending`, {
      method: 'POST',
      body: { seconds },
    });
  },

  /** Xử lý tác vụ rollup recognition (serviceClients). */
  async rollupRecognition(date: string) {
    return request(`${config.services.accessService}/internal/access/rollup-recognition`, {
      method: 'POST',
      body: { date },
    });
  },
};

export const userClient = {
  /** Lấy thông tin user (serviceClients). */
  async getUser(id: string) {
    return request(`${config.services.userService}/internal/users/${id}`);
  },

  /** Lấy thông tin users (serviceClients). */
  async getUsers(ids: string[]): Promise<Record<string, any>> {
    if (ids.length === 0) return {};
    return request(`${config.services.userService}/internal/users/batch`, {
      method: 'POST',
      body: { ids },
    });
  },

  /** Lấy thông tin users by role (serviceClients). */
  async getUsersByRole(role: string) {
    return request(`${config.services.userService}/internal/users?role=${role}`);
  },

  /** Lấy thông tin expiring memberships (serviceClients). */
  async getExpiringMemberships(days: number) {
    return request(`${config.services.userService}/internal/users/expiring-membership?days=${days}`);
  },
};

export const emailClient = {
  /** Gửi overdue email (serviceClients). */
  async sendOverdueEmail(toEmail: string, bookTitle: string, daysOverdue: number, fineAmount?: number) {
    try {
      const published = await amqpClient.publish('notification.send', {
        emailType: 'overdue',
        toEmail,
        bookTitle,
        daysOverdue,
        fineAmount,
      });
      if (published) return { success: true, via: 'rabbitmq' };
    } catch (err: any) {
      console.error('[AMQP] RabbitMQ publish failed for overdue email:', err.message);
    }

    return request(`${config.services.notificationService}/internal/send-overdue-email`, {
      method: 'POST',
      body: { toEmail, bookTitle, daysOverdue, fineAmount },
    });
  },

  /** Gửi fine email (serviceClients). */
  async sendFineEmail(toEmail: string, bookTitle: string, fineAmount: number, daysOverdue: number) {
    try {
      const published = await amqpClient.publish('notification.send', {
        emailType: 'fine',
        toEmail,
        bookTitle,
        fineAmount,
        daysOverdue,
      });
      if (published) return { success: true, via: 'rabbitmq' };
    } catch (err: any) {
      console.error('[AMQP] RabbitMQ publish failed for fine email:', err.message);
    }

    return request(`${config.services.notificationService}/internal/send-fine-email`, {
      method: 'POST',
      body: { toEmail, bookTitle, fineAmount, daysOverdue },
    });
  },

  /** Gửi membership expiry email (serviceClients). */
  async sendMembershipExpiryEmail(toEmail: string, expiryDate: string) {
    try {
      const published = await amqpClient.publish('notification.send', {
        emailType: 'membership_expiry',
        toEmail,
        expiryDate,
      });
      if (published) return { success: true, via: 'rabbitmq' };
    } catch (err: any) {
      console.error('[AMQP] RabbitMQ publish failed for membership expiry email:', err.message);
    }

    return request(`${config.services.notificationService}/internal/send-membership-expiry-email`, {
      method: 'POST',
      body: { toEmail, expiryDate },
    });
  },
};
