import { amqpClient } from '../clients/AmqpClient';

/** Phát sự kiện event (eventPublisher). */
export async function publishEvent(type: string, payload: Record<string, any>) {
  try {
    await amqpClient.publish(type, payload);
  } catch (error: any) {
    console.error('Failed to publish event to RabbitMQ:', type, error.message);
  }
}
