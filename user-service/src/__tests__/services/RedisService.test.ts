jest.unmock('../../services/RedisService');

const mockRedisClient = {
  on: jest.fn(),
  rpush: jest.fn().mockResolvedValue(1),
  lpop: jest.fn().mockResolvedValue(null),
  lpush: jest.fn().mockResolvedValue(1),
};

jest.mock('ioredis', () => jest.fn().mockImplementation(() => mockRedisClient));

jest.mock('../../clients/AmqpClient', () => ({
  amqpClient: {
    publishFanout: jest.fn(),
  },
}));

import { RedisService } from '../../services/RedisService';
import { amqpClient } from '../../clients/AmqpClient';

describe('RedisService - publishUserDeleted / publishUserUpdated reliability', () => {
  let service: RedisService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new RedisService();
  });

  it('returns true without writing to outbox when publishFanout succeeds', async () => {
    (amqpClient.publishFanout as jest.Mock).mockResolvedValueOnce(true);

    const ok = await service.publishUserDeleted('u-1', 'u1@example.com');

    expect(ok).toBe(true);
    expect(amqpClient.publishFanout).toHaveBeenCalledTimes(1);
    expect(mockRedisClient.rpush).not.toHaveBeenCalled();
  });

  it('retries once and returns true if the second publishFanout attempt succeeds', async () => {
    (amqpClient.publishFanout as jest.Mock)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);

    const ok = await service.publishUserUpdated('u-2', 'u2@example.com');

    expect(ok).toBe(true);
    expect(amqpClient.publishFanout).toHaveBeenCalledTimes(2);
    expect(mockRedisClient.rpush).not.toHaveBeenCalled();
  });

  it('logs error, persists event to Redis outbox, and returns false when publishFanout rejects both attempts', async () => {
    const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    (amqpClient.publishFanout as jest.Mock).mockResolvedValue(false);

    const ok = await service.publishUserDeleted('u-3', 'u3@example.com');

    expect(ok).toBe(false);
    expect(amqpClient.publishFanout).toHaveBeenCalledTimes(2);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to publish USER_DELETED for userId=u-3'),
      expect.anything()
    );
    expect(mockRedisClient.rpush).toHaveBeenCalledWith(
      'user:events:failed_outbox',
      expect.stringContaining('"event":"USER_DELETED"')
    );
    errSpy.mockRestore();
  });

  it('flushes failed outbox events and stops + re-queues if broker still rejects', async () => {
    const ev1 = JSON.stringify({ event: 'USER_DELETED', user_id: 'u-1' });
    const ev2 = JSON.stringify({ event: 'USER_UPDATED', user_id: 'u-2' });
    mockRedisClient.lpop
      .mockResolvedValueOnce(ev1)
      .mockResolvedValueOnce(ev2);
    (amqpClient.publishFanout as jest.Mock)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    const flushed = await service.flushFailedUserEvents();

    expect(flushed).toBe(1);
    expect(mockRedisClient.lpush).toHaveBeenCalledWith('user:events:failed_outbox', ev2);
  });
});
