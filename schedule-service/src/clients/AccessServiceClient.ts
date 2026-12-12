import { config } from '../config';
import { getServiceToken } from '../../../shared/auth';

export interface StaffPresenceStatus {
  inside: boolean;
  currentStatus: 'inside' | 'outside' | 'pending' | 'unknown';
  lastEntryAt: string | null;
  lastExitAt: string | null;
  isExpired: boolean;
  reachable: boolean;
}

/**
 * Truy vấn trạng thái hiện diện (inside/outside) của nhân viên/admin từ access-service.
 * Tái sử dụng endpoint nội bộ `GET /internal/access/patrons/:id/status`.
 */
export async function getStaffPresenceStatus(staffId: string): Promise<StaffPresenceStatus> {
  const token = getServiceToken('schedule-service', config.serviceJwtSecret);
  const url = `${config.accessServiceUrl}/internal/access/patrons/${encodeURIComponent(staffId)}/status`;

  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });

    if (!res.ok) {
      return {
        inside: false,
        currentStatus: 'unknown',
        lastEntryAt: null,
        lastExitAt: null,
        isExpired: false,
        reachable: false,
      };
    }

    const data = (await res.json()) as any;
    const rawStatus = String(data?.currentStatus ?? data?.current_status ?? 'outside');
    const lastEntryAt: string | null = data?.lastEntryAt ?? data?.last_entry_at ?? null;
    const lastExitAt: string | null = data?.lastExitAt ?? data?.last_exit_at ?? null;

    if (rawStatus !== 'inside') {
      return {
        inside: false,
        currentStatus: rawStatus === 'pending' ? 'pending' : 'outside',
        lastEntryAt,
        lastExitAt,
        isExpired: false,
        reachable: true,
      };
    }

    let isExpired = false;
    if (lastEntryAt && config.maxEntryHours > 0) {
      const elapsedMs = Date.now() - new Date(lastEntryAt).getTime();
      if (Number.isFinite(elapsedMs) && elapsedMs >= config.maxEntryHours * 60 * 60 * 1000) {
        isExpired = true;
      }
    }

    return {
      inside: !isExpired,
      currentStatus: 'inside',
      lastEntryAt,
      lastExitAt,
      isExpired,
      reachable: true,
    };
  } catch (err: any) {
    console.error('[AccessServiceClient] Failed to fetch staff presence:', err?.message || err);
    return {
      inside: false,
      currentStatus: 'unknown',
      lastEntryAt: null,
      lastExitAt: null,
      isExpired: false,
      reachable: false,
    };
  }
}
