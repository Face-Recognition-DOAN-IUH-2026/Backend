import { Request, Response } from 'express';
import type { AuthRequest } from '../../../shared/auth/types';
import { userService } from '../services';

const AVATAR_MAX_SIZE = 5 * 1024 * 1024;
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];

export class UserController {
  /** Lấy danh sách toàn bộ người dùng có phân trang theo tham số skip và limit. */
  async getAll(req: AuthRequest, res: Response) {
    try {
      const skip = parseInt(typeof req.query.skip === 'string' ? req.query.skip : '0', 10) || 0;
      const limit = parseInt(typeof req.query.limit === 'string' ? req.query.limit : '200', 10) || 200;
      const result = await userService.getAllUsers(skip, limit);
      res.json(result);
    } catch (error: any) {
        console.error('Delete User Error:', error);
      res.status(500).json({ error: 'Failed to fetch users' });
    }
  }

  /** Lấy thông tin chi tiết một người dùng theo ID; chỉ cho phép admin hoặc chính chủ tài khoản truy cập. */
  async getById(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid user ID' });
        return;
      }
      const callerId = req.user?.userId || req.user?.id;
      if (req.user?.role !== 'admin' && callerId !== id) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }
      const user = await userService.getUserById(id);
      res.json(user);
    } catch (error: any) {
        console.error('Delete User Error:', error);
      res.status(404).json({ error: error.message });
    }
  }

  /** Lấy thông tin hồ sơ của người dùng đang đăng nhập dựa trên token xác thực. */
  async getMe(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }
      const user = await userService.getUserById(req.user.userId);
      res.json(user);
    } catch (error: any) {
        console.error('Delete User Error:', error);
      res.status(404).json({ error: error.message });
    }
  }

  /** Cập nhật thông tin hồ sơ cá nhân (họ tên, số điện thoại, địa chỉ) của người dùng đang đăng nhập. */
  async updateProfile(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }
      const { full_name, phone, permanent_address } = req.body;
      const result = await userService.updateProfile(req.user.userId, {
        fullName: full_name,
        phone,
        permanentAddress: permanent_address,
      });
      res.json(result);
    } catch (error: any) {
        console.error('Delete User Error:', error);
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Kiểm tra mật khẩu hiện tại và gửi mã OTP xác nhận đổi mật khẩu đến email của người dùng. */
  async requestPasswordChangeOtp(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }
      const old_password = req.body?.old_password || req.body?.current_password;
      const new_password = req.body?.new_password;
      if (!old_password || !new_password) {
        res.status(400).json({ error: 'Vui lòng nhập mật khẩu hiện tại và mật khẩu mới' });
        return;
      }
      await userService.requestPasswordChangeOtp(req.user.userId, old_password, new_password);
      res.json({ message: 'Mã xác thực OTP đã được gửi đến email của bạn' });
    } catch (error: any) {
      console.error('Request Password Change OTP Error:', error);
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Đổi mật khẩu cho người dùng đang đăng nhập bằng mã OTP hoặc xác thực trực tiếp qua mật khẩu cũ. */
  async changePassword(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }
      const old_password = req.body?.old_password || req.body?.current_password;
      const new_password = req.body?.new_password;
      const code = req.body?.code || req.body?.otp;

      if (code) {
        await userService.verifyAndChangePassword(req.user.userId, code, new_password);
        res.json({ message: 'Đổi mật khẩu thành công' });
        return;
      }

      if (!old_password || !new_password) {
        res.status(400).json({ error: 'Vui lòng nhập mật khẩu cũ và mới' });
        return;
      }
      await userService.changePassword(req.user.userId, old_password, new_password);
      res.json({ message: 'Đổi mật khẩu thành công' });
    } catch (error: any) {
      console.error('Change Password Error:', error);
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Kiểm tra định dạng email mới và gửi mã OTP xác nhận đổi email đến địa chỉ mới. */
  async requestEmailChangeOtp(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }
      const { new_email } = req.body;
      if (!new_email || typeof new_email !== 'string') {
        res.status(400).json({ error: 'Vui lòng nhập email mới' });
        return;
      }
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(new_email.trim())) {
        res.status(400).json({ error: 'Định dạng email mới không hợp lệ' });
        return;
      }
      await userService.requestEmailChangeOtp(req.user.userId, new_email);
      res.json({ message: 'Đã gửi mã OTP đến email mới' });
    } catch (error: any) {
      console.error('Request Email Change OTP Error:', error);
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Xác thực mã OTP và cập nhật địa chỉ email mới cho người dùng đang đăng nhập. */
  async verifyAndChangeEmail(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }
      const new_email = req.body?.new_email;
      const code = req.body?.code || req.body?.otp;
      if (!new_email || !code) {
        res.status(400).json({ error: 'Vui lòng nhập email mới và mã OTP' });
        return;
      }
      await userService.verifyAndChangeEmail(req.user.userId, new_email, String(code).trim());
      res.json({ message: 'Đổi email thành công' });
    } catch (error: any) {
      console.error('Verify Email Change Error:', error);
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Xóa tài khoản người dùng khỏi hệ thống theo ID. */
  async delete(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid user ID' });
        return;
      }
      const result = await userService.deleteUser(id);
      res.json(result);
    } catch (error: any) {
        console.error('Delete User Error:', error);
      res.status(error.statusCode || 404).json({ error: error.message });
    }
  }

  /** Khôi phục tài khoản người dùng đã bị khóa hoặc vô hiệu hóa theo ID. */
  async restore(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid user ID' });
        return;
      }
      const user = await userService.restoreUser(id);
      res.json(user);
    } catch (error: any) {
        console.error('Delete User Error:', error);
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Cho phép quản trị viên cập nhật toàn bộ thông tin tài khoản, vai trò, trạng thái và thẻ của người dùng theo ID. */
  async adminUpdateUser(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid user ID' });
        return;
      }
      const result = await userService.adminUpdateUser(id, {
        fullName: req.body.full_name,
        phone: req.body.phone,
        studentCode: req.body.student_code,
        className: req.body.class_name,
        identityNumber: req.body.identity_number,
        course: req.body.course,
        permanentAddress: req.body.permanent_address,
        cardNumber: req.body.card_number,
        issueDate: req.body.issue_date,
        membershipExpiry: req.body.membership_expiry,
        role: req.body.role,
        status: req.body.status,
        suspendedReason: req.body.suspended_reason,
        avatarUrl: req.body.avatar_url,
      });
      res.json(result);
    } catch (error: any) {
      console.error('AdminUpdateUser Error:', error);
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Cập nhật trạng thái ra/vào thư viện (`inside` hoặc `outside`) và camera ghi nhận gần nhất cho người dùng. */
  async updateAccessStatus(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid user ID' });
        return;
      }

      const { current_status, currentStatus, camera_id, cameraId } = req.body;
      const nextStatus = current_status ?? currentStatus;
      if (!['inside', 'outside'].includes(nextStatus)) {
        res.status(400).json({ error: 'current_status must be inside or outside' });
        return;
      }

      const user = await userService.updateAccessStatus(
        id,
        nextStatus,
        camera_id ?? cameraId ?? null,
      );
      res.json(user);
    } catch (error: any) {
        console.error('Delete User Error:', error);
      res.status(error.statusCode || 404).json({ error: error.message });
    }
  }

  /** Kiểm tra định dạng/dung lượng ảnh (JPG, PNG, WebP tối đa 5MB) và tải lên ảnh đại diện mới cho người dùng. */
  async uploadAvatar(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }

      const file = (req as any).file;
      if (!file) {
        res.status(400).json({ error: 'Vui l� ch?n file ?nh' });
        return;
      }

      if (!ALLOWED_MIME.includes(file.mimetype)) {
        res.status(400).json({ error: 'Chi ch?p nh?n JPG, PNG ho?c WebP' });
        return;
      }

      if (file.size > AVATAR_MAX_SIZE) {
        res.status(400).json({ error: 'Kich thuoc anh toi da 5MB' });
        return;
      }

      const avatarUrl = await userService.updateAvatar(req.user.userId, file.buffer, file.mimetype);
      res.json({ avatarUrl, avatar_url: avatarUrl });
    } catch (error: any) {
      console.error('Upload Avatar Error:', error);
      res.status(error.statusCode || 500).json({ error: error.message || 'Tải lên ảnh đại diện thất bại' });
    }
  }

  /** Xóa ảnh đại diện hiện tại của người dùng đang đăng nhập. */
  async deleteAvatar(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }

      await userService.deleteAvatar(req.user.userId);
      res.json({ message: 'Xóa ảnh đại diện thành công' });
    } catch (error: any) {
      console.error('Delete Avatar Error:', error);
      res.status(error.statusCode || 500).json({ error: error.message || 'Xóa ảnh đại diện thất bại' });
    }
  }
}

export const userController = new UserController();
