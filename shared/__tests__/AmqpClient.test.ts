const mockChannel = {
  assertExchange: jest.fn().mockResolvedValue({}),
  assertQueue: jest.fn().mockImplementation(async (name: string) => ({ queue: name || 'amq.gen-anon' })),
  bindQueue: jest.fn().mockResolvedValue({}),
  consume: jest.fn(),
  publish: jest.fn().mockReturnValue(true),
  ack: jest.fn(),
  nack: jest.fn(),
  on: jest.fn(),
  close: jest.fn().mockResolvedValue(undefined),
};

const mockConnection = {
  createChannel: jest.fn().mockResolvedValue(mockChannel),
  on: jest.fn(),
  close: jest.fn().mockResolvedValue(undefined),
};

jest.mock('amqplib', () => ({
  connect: jest.fn().mockResolvedValue(mockConnection),
}));

import { AmqpClient } from '../AmqpClient';

describe('AmqpClient - Durable Fanout, Retry TTL + DLX & DLQ', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('declares durable named queue, DLQ, and retry queue with DLX back to targetQueue', async () => {
    const client = new AmqpClient('amqp://localhost');
    await client.subscribeFanoutReliable(
      'user.events.fanout',
      async () => {},
      'user.events.fanout.access-service'
    );

    expect(mockChannel.assertExchange).toHaveBeenCalledWith('user.events.fanout', 'fanout', { durable: true });
    expect(mockChannel.assertQueue).toHaveBeenCalledWith('user.events.fanout.access-service', {
      durable: true,
      exclusive: false,
      autoDelete: false,
    });
    expect(mockChannel.assertQueue).toHaveBeenCalledWith('user.events.fanout.access-service.dlq', { durable: true });
    expect(mockChannel.assertQueue).toHaveBeenCalledWith('user.events.fanout.access-service.retry', {
      durable: true,
      messageTtl: 5000,
      deadLetterExchange: '',
      deadLetterRoutingKey: 'user.events.fanout.access-service',
    });
    expect(mockChannel.bindQueue).toHaveBeenCalledWith(
      'user.events.fanout.access-service',
      'user.events.fanout',
      ''
    );
  });

  it('routes failed fanout message to .retry queue (not fanout exchange) when retries < 3, and to .dlq at retries >= 3', async () => {
    const client = new AmqpClient('amqp://localhost');
    await client.subscribeFanoutReliable(
      'user.events.fanout',
      async () => {
        throw new Error('DB connection lost');
      },
      'user.events.fanout.schedule-service'
    );

    const consumerCb = mockChannel.consume.mock.calls[0][1];

    // Retry 1 (x-retry-count missing -> 0 -> 1)
    const msg1: any = {
      content: Buffer.from(JSON.stringify({ event: 'USER_DELETED', user_id: 'u1' })),
      properties: { headers: {} },
      fields: { routingKey: '' },
    };
    await consumerCb(msg1);
    expect(mockChannel.publish).toHaveBeenCalledWith(
      '',
      'user.events.fanout.schedule-service.retry',
      msg1.content,
      expect.objectContaining({
        persistent: true,
        headers: expect.objectContaining({ 'x-retry-count': 1 }),
      })
    );
    expect(mockChannel.ack).toHaveBeenCalledWith(msg1);

    // Exhausted retries (x-retry-count = 3 -> DLQ)
    mockChannel.publish.mockClear();
    mockChannel.ack.mockClear();
    const msgMax: any = {
      content: Buffer.from(JSON.stringify({ event: 'USER_DELETED', user_id: 'u1' })),
      properties: { headers: { 'x-retry-count': 3 } },
      fields: { routingKey: '' },
    };
    await consumerCb(msgMax);
    expect(mockChannel.publish).toHaveBeenCalledWith(
      '',
      'user.events.fanout.schedule-service.dlq',
      msgMax.content,
      expect.objectContaining({
        persistent: true,
        headers: expect.objectContaining({ 'x-dlq-reason': 'DB connection lost' }),
      })
    );
    expect(mockChannel.ack).toHaveBeenCalledWith(msgMax);
  });

  it('nacks malformed JSON without retrying', async () => {
    const client = new AmqpClient('amqp://localhost');
    await client.subscribeFanoutReliable('user.events.fanout', async () => {}, 'q.test');
    const consumerCb = mockChannel.consume.mock.calls[0][1];

    const badMsg: any = {
      content: Buffer.from('{bad-json'),
      properties: { headers: {} },
      fields: { routingKey: '' },
    };
    await consumerCb(badMsg);
    expect(mockChannel.nack).toHaveBeenCalledWith(badMsg, false, false);
    expect(mockChannel.publish).not.toHaveBeenCalled();
  });

  it('uses delayed .retry queue with DLX in consume() instead of republishing immediately to topic exchange', async () => {
    const client = new AmqpClient('amqp://localhost');
    await client.consume('borrow.fine_paid.q', ['fine.paid'], async () => {
      throw new Error('Temporary timeout');
    });

    expect(mockChannel.assertQueue).toHaveBeenCalledWith('borrow.fine_paid.q.retry', {
      durable: true,
      messageTtl: 5000,
      deadLetterExchange: '',
      deadLetterRoutingKey: 'borrow.fine_paid.q',
    });

    const consumerCb = mockChannel.consume.mock.calls[0][1];
    const msg: any = {
      content: Buffer.from(JSON.stringify({ eventId: 'e1', eventType: 'fine.paid', payload: {} })),
      properties: { headers: {} },
      fields: { routingKey: 'fine.paid' },
    };
    await consumerCb(msg);

    expect(mockChannel.publish).toHaveBeenCalledWith(
      '',
      'borrow.fine_paid.q.retry',
      msg.content,
      expect.objectContaining({
        persistent: true,
        headers: expect.objectContaining({ 'x-retry-count': 1 }),
      })
    );
    expect(mockChannel.ack).toHaveBeenCalledWith(msg);
  });
});
