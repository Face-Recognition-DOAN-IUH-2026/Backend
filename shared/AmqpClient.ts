import amqp, { ChannelModel, ConfirmChannel, ConsumeMessage, Options } from 'amqplib';
import crypto from 'crypto';

export interface EventEnvelope<T = any> {
  eventId: string;
  eventType: string;
  eventVersion: number;
  occurredAt: string;
  correlationId?: string;
  producer: string;
  payload: T;
}

export class AmqpClient {
  private connection: ChannelModel | null = null;
  private channel: ConfirmChannel | null = null;
  private exchangeName = 'library.exchange';
  private rabbitmqUrl: string;
  private serviceName: string;
  private isConnecting = false;

  constructor(serviceName: string) {
    this.rabbitmqUrl = process.env.RABBITMQ_URL || 'amqp://guest:guest@rabbitmq:5672';
    this.serviceName = serviceName;
    if (this.rabbitmqUrl.includes('guest:guest')) {
      console.warn(`[AMQP] WARNING: ${serviceName} using default guest:guest credentials. Change RABBITMQ_URL in production!`);
    }
  }

  async connect(retries = 10, delay = 5000): Promise<void> {
    if (this.connection) return;
    if (this.isConnecting) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      return this.connect(retries, delay);
    }
    this.isConnecting = true;

    for (let i = 0; i < retries; i++) {
      try {
        console.log(`[AMQP] Connecting to RabbitMQ at ${this.rabbitmqUrl} (Attempt ${i + 1}/${retries})...`);
        const conn = await amqp.connect(this.rabbitmqUrl);
        const ch = await conn.createConfirmChannel();

        // Ensure topic exchange exists
        await ch.assertExchange(this.exchangeName, 'topic', { durable: true });

        conn.on('error', (err: any) => {
          console.error('[AMQP] Connection error:', err.message);
          this.handleDisconnect();
        });

        conn.on('close', () => {
          console.warn('[AMQP] Connection closed.');
          this.handleDisconnect();
        });

        this.connection = conn;
        this.channel = ch;

        console.log('[AMQP] Connected to RabbitMQ successfully.');
        this.isConnecting = false;
        return;
      } catch (err: any) {
        console.error(`[AMQP] Connection failed: ${err.message}. Retrying in ${delay}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
    this.isConnecting = false;
    throw new Error('[AMQP] Could not connect to RabbitMQ');
  }

  private handleDisconnect() {
    this.connection = null;
    this.channel = null;
    console.log('[AMQP] Reconnecting in 5 seconds...');
    setTimeout(() => this.connect().catch(() => {}), 5000);
  }

  /** Gửi message qua ConfirmChannel và chờ broker xác nhận đã nhận message (hoặc timeout 5s). */
  private publishAndConfirm(
    ch: ConfirmChannel,
    exchange: string,
    routingKey: string,
    content: Buffer,
    options: Options.Publish
  ): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      }, 5000);

      try {
        ch.publish(exchange, routingKey, content, options, (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(!err);
        });
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      }
    });
  }

  async publish(routingKey: string, payload: any, correlationId?: string): Promise<boolean> {
    try {
      if (!this.channel) {
        await this.connect();
      }
      if (!this.channel) throw new Error('No AMQP channel available');

      const envelope: EventEnvelope = {
        eventId: crypto.randomUUID(),
        eventType: routingKey,
        eventVersion: 1,
        occurredAt: new Date().toISOString(),
        correlationId,
        producer: this.serviceName,
        payload,
      };

      const content = Buffer.from(JSON.stringify(envelope));
      return await this.publishAndConfirm(this.channel, this.exchangeName, routingKey, content, {
        persistent: true,
      });
    } catch (err: any) {
      console.error(`[AMQP] Publish error for routingKey=${routingKey}:`, err.message);
      return false;
    }
  }

  async publishFanout(
    exchangeName: string,
    payload: any,
    options?: { durable?: boolean; persistent?: boolean }
  ): Promise<boolean> {
    try {
      if (!this.channel) await this.connect();
      if (!this.channel) throw new Error('No AMQP channel available');
      const durable = options?.durable ?? true;
      const persistent = options?.persistent ?? true;
      await this.channel.assertExchange(exchangeName, 'fanout', { durable });
      const buffer = Buffer.from(JSON.stringify(payload));
      return await this.publishAndConfirm(this.channel, exchangeName, '', buffer, { persistent });
    } catch (error: any) {
      console.error('[AMQP] Fanout Publish error:', error.message);
      return false;
    }
  }

  async subscribeFanout(
    exchangeName: string,
    onMessage: (payload: any) => void | Promise<void>,
    options?: { durable?: boolean }
  ): Promise<void> {
    if (!this.channel) await this.connect();
    if (!this.channel) throw new Error('No AMQP channel available');
    const durable = options?.durable ?? true;
    await this.channel.assertExchange(exchangeName, 'fanout', { durable });
    const q = await this.channel.assertQueue('', { exclusive: true, autoDelete: true });
    await this.channel.bindQueue(q.queue, exchangeName, '');
    await this.channel.consume(
      q.queue,
      async (msg) => {
        if (!msg) return;
        try {
          const payload = JSON.parse(msg.content.toString());
          await onMessage(payload);
          this.channel?.ack(msg);
        } catch (e) {
          console.error('[AMQP] Fanout error on', exchangeName, e);
          this.channel?.nack(msg, false, false);
        }
      },
      { noAck: false }
    );
    console.log(`[AMQP] Subscribed to fanout exchange: ${exchangeName} (manual ack)`);
  }

  /** Đẩy message vào retry queue (TTL 5s -> DLX về lại targetQueue) hoặc chuyển sang DLQ sau 3 lần thất bại; chỉ ACK khi broker đã confirm. */
  private async handleRetryOrDlq(
    ch: ConfirmChannel,
    msg: ConsumeMessage,
    targetQueue: string,
    retryQueue: string,
    dlq: string,
    errMessage: string
  ): Promise<void> {
    const retries = Number(msg.properties.headers?.['x-retry-count'] || 0);
    const isRetry = retries < 3;
    const destQueue = isRetry ? retryQueue : dlq;
    const headers = isRetry
      ? { ...msg.properties.headers, 'x-retry-count': retries + 1 }
      : { ...msg.properties.headers, 'x-dlq-reason': errMessage };

    if (isRetry) {
      console.warn(`[AMQP] Retry ${retries + 1}/3 on ${targetQueue}: ${errMessage}`);
    } else {
      console.error(`[AMQP] DLQ after 3 retries on ${targetQueue}: ${errMessage}`);
    }

    const confirmed = await this.publishAndConfirm(ch, '', destQueue, msg.content, {
      persistent: true,
      headers,
    });
    if (confirmed) {
      ch.ack(msg);
    } else {
      console.error(`[AMQP] Publish to ${destQueue} not confirmed; requeuing message on ${targetQueue}`);
      ch.nack(msg, false, true);
    }
  }

  async subscribeFanoutReliable(
    exchangeName: string,
    onMessage: (payload: any) => Promise<void>,
    queueName?: string
  ): Promise<void> {
    if (!this.channel) await this.connect();
    if (!this.channel) throw new Error('No AMQP channel available');
    const ch = this.channel;

    await ch.assertExchange(exchangeName, 'fanout', { durable: true });

    let targetQueue: string;
    if (queueName) {
      await ch.assertQueue(queueName, { durable: true, exclusive: false, autoDelete: false });
      targetQueue = queueName;
    } else {
      const q = await ch.assertQueue('', { exclusive: true, autoDelete: true });
      targetQueue = q.queue;
    }

    const prefix = queueName || exchangeName;
    const dlq = `${prefix}.dlq`;
    const retryQueue = `${prefix}.retry`;

    await ch.assertQueue(dlq, { durable: true });
    await ch.assertQueue(retryQueue, {
      durable: true,
      messageTtl: 5000,
      deadLetterExchange: '',
      deadLetterRoutingKey: targetQueue,
    });
    await ch.bindQueue(targetQueue, exchangeName, '');

    await ch.consume(
      targetQueue,
      async (msg) => {
        if (!msg) return;
        try {
          const payload = JSON.parse(msg.content.toString());
          await onMessage(payload);
          ch.ack(msg);
        } catch (e: any) {
          if (e instanceof SyntaxError) {
            console.error(`[AMQP] Invalid JSON on ${targetQueue}:`, e.message);
            ch.nack(msg, false, false);
            return;
          }
          await this.handleRetryOrDlq(ch, msg, targetQueue, retryQueue, dlq, e?.message || 'Unknown error');
        }
      },
      { noAck: false }
    );
    console.log(`[AMQP] Subscribed to fanout exchange: ${exchangeName} (queue=${targetQueue}, manual ack, reliable)`);
  }

  async consume(
    queueName: string,
    routingKeys: string[],
    onMessage: (envelope: EventEnvelope) => Promise<void> | void
  ): Promise<void> {
    if (!this.channel) {
      await this.connect();
    }
    if (!this.channel) throw new Error('No AMQP channel available');

    const ch = this.channel;

    // Declare queue, DLQ, and delayed retry queue (TTL 5s -> DLX back to queueName)
    await ch.assertQueue(queueName, { durable: true });
    const dlq = `${queueName}.dlq`;
    const retryQueue = `${queueName}.retry`;
    await ch.assertQueue(dlq, { durable: true });
    await ch.assertQueue(retryQueue, {
      durable: true,
      messageTtl: 5000,
      deadLetterExchange: '',
      deadLetterRoutingKey: queueName,
    });

    // Bind queue to exchange with each routing key
    for (const key of routingKeys) {
      await ch.bindQueue(queueName, this.exchangeName, key);
      console.log(`[AMQP] Bound queue ${queueName} to routingKey=${key}`);
    }

    // Start consuming
    await ch.consume(
      queueName,
      async (msg: ConsumeMessage | null) => {
        if (!msg) return;
        try {
          const content = msg.content.toString();
          const envelope = JSON.parse(content) as EventEnvelope;
          await onMessage(envelope);
          ch.ack(msg);
        } catch (err: any) {
          if (err instanceof SyntaxError) {
            console.error(`[AMQP] Invalid message on ${queueName}:`, err.message);
            ch.nack(msg, false, false);
            return;
          }
          await this.handleRetryOrDlq(ch, msg, queueName, retryQueue, dlq, err?.message || 'Unknown error');
        }
      },
      { noAck: false }
    );
  }

  async subscribeTopic(
    exchangeName: string,
    routingKey: string,
    queueName: string,
    onMessage: (payload: any, routingKey: string) => Promise<void> | void
  ): Promise<void> {
    if (!this.channel) await this.connect();
    if (!this.channel) throw new Error('No AMQP channel available');

    const ch = this.channel;
    await ch.assertExchange(exchangeName, 'topic', { durable: true });
    await ch.assertQueue(queueName, { durable: true });
    await ch.bindQueue(queueName, exchangeName, routingKey);

    await ch.consume(
      queueName,
      async (msg: ConsumeMessage | null) => {
        if (!msg) return;
        try {
          const content = msg.content.toString();
          let parsed: any;
          try {
            parsed = JSON.parse(content);
          } catch {
            parsed = { raw: content };
          }
          await onMessage(parsed, msg.fields.routingKey);
          ch.ack(msg);
        } catch (err: any) {
          console.error(`[AMQP] Error processing topic message on ${queueName}:`, err.message);
          ch.nack(msg, false, false);
        }
      },
      { noAck: false }
    );
    console.log(`[AMQP] Subscribed to topic exchange ${exchangeName} (key: ${routingKey}, queue: ${queueName})`);
  }
}

