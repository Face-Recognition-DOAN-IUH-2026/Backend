import { Request, Response } from 'express';
import { z } from 'zod';
import { authService } from '../services';
import { setAuthCookie, clearAuthCookie } from '../../../shared/auth';

const registerSchema = z.object({
  email: z.string().trim().min(1, 'Email is required').email('Invalid email format'),
  password: z.string().min(6, 'Password must be at least 6 characters'),
  full_name: z.string().optional(),
  role: z.enum(['user', 'admin', 'staff', 'patron']).optional(),
  student_code: z.string().optional(),
  skip_verification: z.boolean().optional(),
});

const loginSchema = z
  .object({
    email: z.string().trim().email('Invalid email format').optional(),
    student_code: z.string().optional(),
    password: z.string().min(1, 'Password is required'),
  })
  .refine((d) => Boolean(d.email || d.student_code), {
    message: 'Email or student_code is required',
  });

const forgotPasswordSchema = z.object({
  email: z.string().trim().email('Invalid email format'),
});

const resetPasswordSchema = z.object({
  email: z.string().trim().email('Invalid email format'),
  code: z.union([z.string().min(1), z.number()]),
  new_password: z.string().min(6, 'Password must be at least 6 characters'),
});

/** Trả về phản hồi lỗi 400 kèm danh sách chi tiết các lỗi kiểm tra dữ liệu đầu vào từ Zod. */
function validationError(res: Response, issues: z.ZodIssue[]) {
  res.status(400).json({ error: 'Validation Error', detail: issues });
}

export class AuthController {
  /** Xác thực dữ liệu đăng ký tài khoản mới, tạo người dùng qua AuthService và thiết lập cookie xác thực nếu có token. */
  async register(req: Request, res: Response) {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      validationError(res, parsed.error.issues);
      return;
    }
    try {
      const { email, password, full_name, role, student_code, skip_verification } = parsed.data;
      const result = await authService.register(
        {
          email,
          password,
          fullName: full_name,
          role: role || 'user',
          studentCode: student_code,
          skipVerification: skip_verification,
        },
        (req as any).user?.role,
      );
      if (result.access_token) setAuthCookie(res, result.access_token, result.refresh_token);
      res.status(201).json(result);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message || 'Registration failed' });
    }
  }

  /** Xác thực thông tin đăng nhập bằng email hoặc mã sinh viên, cấp cặp token và gắn cookie xác thực. */
  async login(req: Request, res: Response) {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      validationError(res, parsed.error.issues);
      return;
    }
    try {
      const { email, student_code, password } = parsed.data;
      const result = await authService.login({
        email,
        studentCode: student_code,
        password,
      });
      if (result.access_token) setAuthCookie(res, result.access_token, result.refresh_token);
      res.json(result);
    } catch (error: any) {
      res.status(error.statusCode || 401).json({ error: error.message || 'Login failed' });
    }
  }

  /** Giải mã Bearer access token từ header Authorization và trả về thông tin hồ sơ người dùng hiện tại. */
  async getMe(req: Request, res: Response) {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) {
        res.status(401).json({ error: 'No token provided' });
        return;
      }
      const token = authHeader.split(' ')[1];
      const payload = authService.verifyToken(token, 'access');
      const user = await authService.getUserById(payload.userId);
      res.json(user);
    } catch (error: any) {
      res.status(401).json({ error: 'Invalid token' });
    }
  }

  /** Đọc refresh token từ body hoặc cookie, cấp mới cặp access/refresh token và cập nhật cookie xác thực. */
  async refresh(req: Request, res: Response) {
    try {
      const refresh_token = req.body?.refresh_token || req.body?.refreshToken || req.cookies?.refresh_token;
      if (!refresh_token) {
        res.status(400).json({ error: 'refresh_token required' });
        return;
      }
      const result = await authService.refreshToken(refresh_token);
      if (result.access_token) setAuthCookie(res, result.access_token, result.refresh_token);
      res.json(result);
    } catch (error: any) {
      res.status(401).json({ error: error.message || 'Invalid refresh token' });
    }
  }

  /** Xóa cookie xác thực của người dùng khỏi trình duyệt và trả về thông báo đã đăng xuất. */
  async logout(_req: Request, res: Response) {
    clearAuthCookie(res);
    res.json({ message: 'Logged out' });
  }

  /** Kiểm tra email hợp lệ và yêu cầu gửi mã khôi phục mật khẩu qua email cho người dùng. */
  async forgotPassword(req: Request, res: Response) {
    const parsed = forgotPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      validationError(res, parsed.error.issues);
      return;
    }
    try {
      await authService.forgotPassword(parsed.data.email);
      res.json({ message: 'Da gui ma reset qua email' });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Kiểm tra mã khôi phục mật khẩu gửi kèm email có hợp lệ và còn hiệu lực hay không. */
  async verifyResetCode(req: Request, res: Response) {
    try {
      const { email, code } = req.body;
      if (!email || !code) {
        res.status(400).json({ error: 'Email va ma reset la bat buoc' });
        return;
      }
      const isValid = await authService.verifyResetCode(email, code);
      if (!isValid) {
        res.status(400).json({ error: 'Mã khôi phục không hợp lệ hoặc đã hết hạn' });
        return;
      }
      res.json({ valid: true });
    } catch (error: any) {
      res.status(400).json({ error: error.message });
    }
  }

  /** Xác thực email, mã khôi phục và mật khẩu mới rồi tiến hành đặt lại mật khẩu cho tài khoản. */
  async resetPassword(req: Request, res: Response) {
    const parsed = resetPasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      validationError(res, parsed.error.issues);
      return;
    }
    try {
      const { email, code, new_password } = parsed.data;
      await authService.resetPassword(email, code as string, new_password);
      res.json({ message: 'Đặt lại mật khẩu thành công' });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Kiểm tra email và mã xác thực từ request để hoàn tất kích hoạt/xác minh email người dùng. */
  async verifyEmail(req: Request, res: Response) {
    try {
      const { email, code } = req.body;
      if (!email || !code) {
        res.status(400).json({ error: 'Email va ma xac thuc la bat buoc' });
        return;
      }
      await authService.verifyEmail(email, code);
      res.json({ message: 'Xác thực email thành công' });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Kiểm tra email đầu vào và gửi lại mã xác thực email mới cho người dùng. */
  async resendVerification(req: Request, res: Response) {
    try {
      const { email } = req.body;
      if (!email) {
        res.status(400).json({ error: 'Email la bat buoc' });
        return;
      }
      await authService.resendVerificationEmail(email);
      res.json({ message: 'Da gui ma xac thuc moi' });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Tiếp nhận yêu cầu đổi email khi nhập sai lúc đăng ký và gửi mã OTP đến địa chỉ email mới. */
  async requestEmailCorrection(req: Request, res: Response) {
    try {
      const { current_email, new_email } = req.body;
      if (!current_email || !new_email) {
        res.status(400).json({ error: 'current_email va new_email la bat buoc' });
        return;
      }
      await authService.requestEmailCorrection(current_email, new_email);
      res.json({ message: 'Da gui ma OTP den email moi' });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Xác thực mã OTP của email mới để cập nhật địa chỉ email và đánh dấu đã xác minh tài khoản. */
  async verifyEmailCorrection(req: Request, res: Response) {
    try {
      const { current_email, new_email, code } = req.body;
      if (!current_email || !new_email || !code) {
        res.status(400).json({ error: 'current_email, new_email, va code la bat buoc' });
        return;
      }
      await authService.verifyEmailAndCorrect(current_email, new_email, code);
      res.json({ message: 'Đổi email và xác thực thành công' });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }
}

export const authController = new AuthController();
