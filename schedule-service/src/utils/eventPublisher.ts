import { amqpClient } from '../clients/AmqpClient';

/** Phát sự kiện lên RabbitMQ theo loại sự kiện và dữ liệu đi kèm, ghi log lỗi nếu gửi thất bại. */
export async function publishEvent(type: string, payload: Record<string, any>) {
  try {
    await amqpClient.publish(type, payload);
  } catch (error: any) {
    console.error('Failed to publish event to RabbitMQ:', type, error.message);
  }
}
