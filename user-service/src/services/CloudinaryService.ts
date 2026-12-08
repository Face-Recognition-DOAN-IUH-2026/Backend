import { v2 as cloudinary } from 'cloudinary';
import { config } from '../config';

cloudinary.config({
  cloud_name: config.cloudinary.cloudName,
  api_key: config.cloudinary.apiKey,
  api_secret: config.cloudinary.apiSecret,
});

export class CloudinaryService {
  /** Tải ảnh đại diện dạng Buffer lên thư mục `avatars` trên Cloudinary và trả về URL bảo mật `secure_url`. */
  async uploadAvatar(userId: string, buffer: Buffer, mimeType: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder: 'avatars',
          public_id: userId,
          resource_type: 'image',
          overwrite: true,
        },
        (error, result) => {
          if (error) reject(error);
          else resolve(result!.secure_url);
        }
      );
      uploadStream.end(buffer);
    });
  }

  /** Xóa ảnh đại diện của người dùng trên Cloudinary theo `userId`, bỏ qua nếu ảnh không tồn tại. */
  async deleteAvatar(userId: string): Promise<void> {
    try {
      await cloudinary.uploader.destroy(`avatars/${userId}`, { resource_type: 'image' });
    } catch {
      // ignore if file doesn't exist
    }
  }
}