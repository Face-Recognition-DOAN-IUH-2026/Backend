const mockGetPatronAccessStatus = jest.fn();

jest.mock('../../clients/AccessServiceClient', () => ({
  getPatronAccessStatus: (...args: any[]) => mockGetPatronAccessStatus(...args),
}));

import { assertOperatorInsideLibrary } from '../../utils/operatorPresence';

describe('assertOperatorInsideLibrary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('allows operator when inside and not expired', async () => {
    mockGetPatronAccessStatus.mockResolvedValueOnce({
      inside: true,
      lastEntryAt: new Date().toISOString(),
      expiresAt: null,
      source: 'access-service',
      isExpired: false,
    });

    await expect(
      assertOperatorInsideLibrary({ user: { id: 'staff-1', role: 'staff' } } as any),
    ).resolves.toBeUndefined();
    expect(mockGetPatronAccessStatus).toHaveBeenCalledWith('staff-1');
  });

  it('throws 403 when operator is outside the library', async () => {
    mockGetPatronAccessStatus.mockResolvedValueOnce({
      inside: false,
      lastEntryAt: null,
      expiresAt: null,
      source: 'access-service',
      isExpired: false,
    });

    await expect(
      assertOperatorInsideLibrary({ user: { id: 'staff-1', role: 'staff' } } as any),
    ).rejects.toMatchObject({ statusCode: 403 });
  });

  it('throws 403 with expiry message when operator session is expired', async () => {
    mockGetPatronAccessStatus.mockResolvedValueOnce({
      inside: false,
      lastEntryAt: '2026-01-01T00:00:00.000Z',
      expiresAt: '2026-01-01T16:00:00.000Z',
      source: 'expired',
      isExpired: true,
    });

    await expect(
      assertOperatorInsideLibrary({ user: { id: 'admin-1', role: 'admin' } } as any),
    ).rejects.toThrow(/hết hạn/);
  });

  it('throws 401 when operator id is missing', async () => {
    await expect(
      assertOperatorInsideLibrary({} as any),
    ).rejects.toMatchObject({ statusCode: 401 });
  });
});
