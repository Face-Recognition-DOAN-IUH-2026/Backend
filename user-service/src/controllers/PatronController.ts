import { Request, Response } from 'express';
import { setAuthCookie } from '../../../shared/auth';
import type { AuthRequest } from '../../../shared/auth/types';
import { patronService, patronImportService } from '../services';

export class PatronController {
  /** Tạo và trả về file Excel mẫu để nhập danh sách độc giả hàng loạt. */
  async getTemplate(_req: Request, res: Response) {
    try {
      const workbook = await patronImportService.generateTemplate();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename=patron_import_template.xlsx');
      await workbook.xlsx.write(res);
      res.end();
    } catch (error: any) {
      res.status(500).json({ error: error.message || 'Không thể tạo file mẫu' });
    }
  }

  /** Đọc file Excel tải lên và trả về kết quả xem trước (phân loại dòng mới, đã tồn tại, hoặc lỗi) trước khi nhập. */
  async previewImport(req: Request, res: Response) {
    try {
      if (!req.file || !req.file.buffer) {
        res.status(400).json({ error: 'Vui lòng tải lên file Excel (.xlsx)' });
        return;
      }
      const result = await patronImportService.preview(req.file.buffer);
      res.json(result);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message || 'Lỗi đọc file Excel' });
    }
  }

  /** Thực thi nhập danh sách độc giả từ file Excel theo chế độ bỏ qua (skip) hoặc cập nhật (update) bản ghi trùng. */
  async executeImport(req: Request, res: Response) {
    try {
      if (!req.file || !req.file.buffer) {
        res.status(400).json({ error: 'Vui lòng tải lên file Excel (.xlsx)' });
        return;
      }
      const mode = req.body?.mode === 'update' ? 'update' : 'skip';
      const result = await patronImportService.execute(req.file.buffer, mode);
      res.json(result);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message || 'Lỗi import độc giả' });
    }
  }

  /** Lấy thông tin hồ sơ của độc giả đang đăng nhập dựa trên token xác thực. */
  async getMe(req: AuthRequest, res: Response) {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Not authenticated' });
        return;
      }
      const patron = await patronService.getById(req.user.userId);
      res.json(patron);
    } catch (error: any) {
      res.status(404).json({ error: error.message });
    }
  }

  /** Xác thực đăng nhập độc giả bằng mã sinh viên và mật khẩu, đồng thời thiết lập cookie phiên đăng nhập. */
  async login(req: Request, res: Response) {
    try {
      const { student_code, password } = req.body;
      if (!student_code || !password) {
        res.status(400).json({ error: 'student_code and password are required' });
        return;
      }
      const authService = (await import('../services')).authService;
      const result = await authService.login({ studentCode: student_code, password });
      if (result.access_token) setAuthCookie(res, result.access_token, result.refresh_token);
      res.json(result);
    } catch (error: any) {
      res.status(error.statusCode || 401).json({ error: error.message || 'Login failed' });
    }
  }

  /** Lấy số liệu thống kê tổng quan về độc giả, bao gồm tổng số đang hoạt động và số lượng đang trong thư viện. */
  async getStats(_req: AuthRequest, res: Response) {
    try {
      const stats = await patronService.getStats();
      res.json(stats);
    } catch (error: any) {
      res.status(500).json({ error: 'Failed to fetch stats' });
    }
  }

  /** Đổi mật khẩu cho độc giả; cho phép chính chủ hoặc admin/nhân viên thực hiện với mật khẩu mới tối thiểu 6 ký tự. */
  async changePassword(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid patron ID' });
        return;
      }
      const currentUser = req.user;
      if (!currentUser) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const isAdminOrStaff = currentUser.role === 'admin' || currentUser.role === 'staff';
      if (currentUser.userId !== id && !isAdminOrStaff) {
        res.status(403).json({ error: 'You can only change your own password' });
        return;
      }
      const { current_password, new_password } = req.body;
      if (!new_password || new_password.length < 6) {
        res.status(400).json({ error: 'New password must be at least 6 characters' });
        return;
      }
      await patronService.changePassword(
        id,
        current_password ?? null,
        new_password,
      );
      res.json({ success: true, message: 'Password changed successfully' });
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Khôi phục tài khoản độc giả đã bị vô hiệu hóa hoặc khóa trước đó theo ID. */
  async restore(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid patron ID' });
        return;
      }
      const patron = await patronService.restorePatron(id);
      res.json(patron);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Tạm khóa thẻ thư viện của độc giả kèm lý do khóa bắt buộc. */
  async suspendCard(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid patron ID' });
        return;
      }
      const { reason } = req.body;
      if (!reason) {
        res.status(400).json({ error: 'Suspension reason is required' });
        return;
      }
      const patron = await patronService.suspendCard(id, reason);
      res.json(patron);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }

  /** Gia hạn thời gian sử dụng thẻ thư viện cho độc giả theo ID. */
  async renewCard(req: AuthRequest, res: Response) {
    try {
      const id = req.params.id;
      if (!id || id === 'undefined') {
        res.status(400).json({ error: 'Invalid patron ID' });
        return;
      }
      const patron = await patronService.renewCard(id);
      res.json(patron);
    } catch (error: any) {
      res.status(error.statusCode || 400).json({ error: error.message });
    }
  }
}

export const patronController = new PatronController();
