import { config } from '../config';
import { HttpError } from '../../../shared/error-handler';
import { getServiceToken } from '../../../shared/auth';
import { CircuitBreaker } from '../../../shared/utils/circuitBreaker';

const circuit = new CircuitBreaker(5, 60_000);

export interface PatronSummary {
  id: string;
  fullName?: string | null;
  full_name?: string | null;
  studentCode?: string | null;
  student_code?: string | null;
  email?: string | null;
  cardNumber?: string | null;
  card_number?: string | null;
  currentStatus?: string | null;
  current_status?: string | null;
}

/** Xử lý tác vụ request (UserServiceClient). */
async function request(path: string, init?: RequestInit) {
  if (!circuit.canRequest()) {
    throw new HttpError(503, 'user-service is temporarily unavailable');
  }
  try {
    const res = await fetch(`${config.userServiceUrl}${path}`, {
      ...init,
      headers: {
        'Authorization': `Bearer ${getServiceToken('borrow-service', config.jwtSecret)}`,
        ...(init?.headers || {}),
      },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status >= 500) {
      circuit.recordFailure();
      throw new HttpError(503, 'Cannot lookup patron right now');
    }
    circuit.recordSuccess();
    return res;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    circuit.recordFailure();
    throw new HttpError(503, 'Không thể tra cứu độc giả');
  }
}

/** Xử lý tác vụ lookup patron by student code (UserServiceClient). */
export async function lookupPatronByStudentCode(studentCode: string): Promise<PatronSummary> {
  let normalized = studentCode.trim();
  const dynamicMatch = normalized.match(/^IUH-([A-Za-z0-9]+)-\d+$/i);
  if (dynamicMatch) {
    normalized = dynamicMatch[1];
  }
  if (!normalized) throw new HttpError(400, 'student_code is required');
  const res = await request(`/internal/patrons/lookup?student_code=${encodeURIComponent(normalized)}`);
  if (res.status !== 200) throw new HttpError(404, 'Không tìm thấy độc giả');
  const data = await res.json() as any;
  if (!data.exists || !data.patron) throw new HttpError(404, 'Không tìm thấy độc giả voi MSSV nay');
  return data.patron;
}

/** Xử lý tác vụ lookup patron by id (UserServiceClient). */
export async function lookupPatronById(id: string): Promise<PatronSummary | null> {
  const res = await request(`/internal/users/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  if (res.status !== 200) throw new HttpError(503, 'Cannot lookup patron right now');
  return res.json() as Promise<PatronSummary>;
}

/** Xử lý tác vụ lookup patrons by ids (UserServiceClient). */
export async function lookupPatronsByIds(ids: string[]): Promise<Map<string, PatronSummary>> {
  if (ids.length === 0) return new Map();
  const res = await request('/internal/users/batch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  if (res.status !== 200) throw new HttpError(503, 'Cannot batch lookup patrons');
  const data = await res.json() as Record<string, PatronSummary>;
  return new Map(Object.entries(data));
}

/** Xử lý tác vụ suspend card auto fine (UserServiceClient). */
export async function suspendCardAutoFine(id: string, reason: string): Promise<any> {
  const res = await request(`/internal/patrons/${encodeURIComponent(id)}/card/suspend-auto-fine`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  });
  if (!res.ok) throw new HttpError(503, 'Cannot suspend card via user-service');
  return res.json();
}

/** Xử lý tác vụ activate card auto fine (UserServiceClient). */
export async function activateCardAutoFine(id: string): Promise<any> {
  const res = await request(`/internal/patrons/${encodeURIComponent(id)}/card/activate-auto-fine`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  });
  if (!res.ok) throw new HttpError(503, 'Cannot activate card via user-service');
  return res.json();
}
