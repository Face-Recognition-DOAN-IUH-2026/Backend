import { Request, Response } from 'express';
import type { AuthRequest } from '../../../shared/auth/types';
import { userService } from '../services';

const AVATAR_MAX_SIZE = 5 * 1024 * 1024;
const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp'];

export class UserController {
  /** Lấy thông tin all (UserController). */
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

  /** Lấy thông tin by id (UserController). */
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

  /** Lấy thông tin me (UserController). */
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

  /** Cập nhật profile (UserController). */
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

  /** Xử lý tác vụ request password change otp (UserController). */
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

  /** Xử lý tác vụ change password (UserController). */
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

  /** Xử lý tác vụ request email change otp (UserController). */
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

  /** Xác thực and change email (UserController). */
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

  /** Xóa trong UserController. */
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

  /** Xử lý tác vụ restore (UserController). */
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

  /** Xử lý tác vụ admin update user (UserController). */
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

  /** Cập nhật access status (UserController). */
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

  /** Tải lên avatar (UserController). */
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

  /** Xóa avatar (UserController). */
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
