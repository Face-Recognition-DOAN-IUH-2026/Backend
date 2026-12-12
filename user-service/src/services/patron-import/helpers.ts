import ExcelJS from 'exceljs';

export interface ParsedPatronRow {
  row: number;
  student_code: string;
  full_name: string;
  class_name: string | null;
  course: string | null;
  email: string;
  email_explicit: boolean;
  phone: string | null;
  identity_number: string | null;
  membership_expiry: string;
  expiry_explicit: boolean;
  status: 'new' | 'exists' | 'error';
  errors: string[];
}

export interface ImportPreviewResult {
  total_rows: number;
  preview: ParsedPatronRow[];
  summary: {
    new: number;
    exists: number;
    error: number;
  };
}

export interface ImportErrorItem {
  row: number;
  student_code: string;
  code: string;
  message: string;
}

export interface ImportExecuteResult {
  total_rows: number;
  imported: number;
  updated: number;
  skipped: number;
  errors: ImportErrorItem[];
}

/** Chuẩn hóa tiêu đề cột Excel (bỏ dấu tiếng Việt, chuyển chữ thường và xóa khoảng trắng thừa) để ánh xạ cột linh hoạt. */
export function normalizeHeader(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd');
}

/** Chuyển giá trị ô Excel bất kỳ sang chuỗi đã cắt khoảng trắng hai đầu, trả về chuỗi rỗng nếu null/undefined. */
export function normalizeString(val: unknown): string {
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

/**
 * Maps low-level DB errors to business error codes.
 * Never leak raw constraint details to API consumers.
 */
export function mapDbError(err: any, fallbackCode: string): { code: string; message: string } {
  const detail: string = err?.detail || err?.message || '';
  if (err?.code === '23505' || /duplicate key value/i.test(detail)) {
    if (/\(email\)/i.test(detail)) {
      return { code: 'duplicate_email', message: 'Email đã được sử dụng bởi người dùng khác' };
    }
    if (/\(identity_number\)/i.test(detail)) {
      return { code: 'duplicate_identity', message: 'CCCD/CMND đã được sử dụng' };
    }
    if (/\(card_number\)/i.test(detail)) {
      return { code: 'card_conflict', message: 'Mã thẻ đã tồn tại trong hệ thống' };
    }
    if (/\(student_code\)/i.test(detail)) {
      return { code: 'duplicate_student_code', message: 'Mã sinh viên đã tồn tại' };
    }
    return { code: 'duplicate_conflict', message: 'Dữ liệu đã tồn tại trong hệ thống' };
  }
  return { code: fallbackCode, message: err?.message || 'Thao tác thất bại' };
}

/**
 * Parse expiry date: cell value > course range (YYYY-09-01) > +4 years (YYYY-09-01)
 */
export function parseExpiry(cellVal: string, course: string | null): string {
  if (cellVal && /^\d{4}-\d{2}-\d{2}$/.test(cellVal)) {
    return cellVal;
  }
  if (course) {
    const rangeMatch = course.match(/(\d{4})\s*[-–]\s*(\d{4})/);
    if (rangeMatch) {
      return `${rangeMatch[2]}-09-01`;
    }
    const singleMatch = course.match(/(\d{4})/);
    if (singleMatch) {
      return `${singleMatch[1]}-09-01`;
    }
  }
  const defaultYear = new Date().getFullYear() + 4;
  return `${defaultYear}-09-01`;
}

/**
 * Generates sample import Excel template
 */
export function buildPatronImportTemplate(): ExcelJS.Workbook {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'IUH Library System';
  workbook.created = new Date();

  const ws = workbook.addWorksheet('Danh sách độc giả', {
    views: [{ showGridLines: true }],
  });

  ws.columns = [
    { header: 'Mã sinh viên*', key: 'student_code', width: 18 },
    { header: 'Họ và tên*', key: 'full_name', width: 26 },
    { header: 'Lớp', key: 'class_name', width: 16 },
    { header: 'Khóa học / Niên khóa', key: 'course', width: 22 },
    { header: 'Email', key: 'email', width: 28 },
    { header: 'Số điện thoại', key: 'phone', width: 18 },
    { header: 'CCCD/CMND', key: 'identity_number', width: 18 },
    { header: 'Hạn thẻ (YYYY-MM-DD)', key: 'membership_expiry', width: 24 },
  ];

  const headerRow = ws.getRow(1);
  headerRow.height = 28;
  headerRow.eachCell((cell) => {
    cell.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: '0B4378' },
    };
    cell.font = {
      name: 'Segoe UI',
      bold: true,
      color: { argb: 'FFFFFF' },
      size: 11,
    };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'CCCCCC' } },
      bottom: { style: 'medium', color: { argb: '083159' } },
      left: { style: 'thin', color: { argb: 'CCCCCC' } },
      right: { style: 'thin', color: { argb: 'CCCCCC' } },
    };
  });

  const sampleRows = [
    [
      '20112201',
      'Nguyễn Văn An',
      'DHKTPM18A',
      '2022-2026',
      '20112201@student.iuh.edu.vn',
      '0912345678',
      '079201001234',
      '2026-09-01',
    ],
    [
      '20112202',
      'Trần Thị Bích',
      'DHQTKD19B',
      '2023-2027',
      '',
      '0987654321',
      '079201005678',
      '',
    ],
  ];

  for (const sample of sampleRows) {
    const addedRow = ws.addRow(sample);
    addedRow.height = 22;
    addedRow.eachCell((cell) => {
      cell.font = { name: 'Segoe UI', size: 10 };
      cell.alignment = { vertical: 'middle' };
    });
  }

  return workbook;
}
