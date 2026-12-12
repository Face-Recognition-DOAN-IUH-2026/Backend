import ExcelJS from 'exceljs';
import { BadRequestError } from '../../errors';
import { toUtcDateStr } from '../../../../shared/utils/date';
import { ParsedPatronRow, normalizeHeader, normalizeString, parseExpiry } from './helpers';

/**
 * Parse rows from Excel buffer and validate internal structure
 */
export async function parsePatronWorkbook(buffer: Buffer): Promise<ParsedPatronRow[]> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as any);
  } catch {
    throw new BadRequestError('Định dạng file không hợp lệ. Vui lòng tải file Excel (.xlsx)');
  }

  const ws = workbook.worksheets[0];
  if (!ws || ws.rowCount < 2) {
    throw new BadRequestError('File Excel trống hoặc không có dữ liệu');
  }

  const headerRow = ws.getRow(1);
  const colMap: Record<string, number> = {};
  headerRow.eachCell((cell, colNumber) => {
    const normalized = normalizeHeader(cell.value);
    if (normalized.includes('ma sinh vien') || normalized.includes('mssv') || normalized.includes('student_code')) {
      colMap.student_code = colNumber;
    } else if (normalized.includes('ho va ten') || normalized.includes('ho ten') || normalized.includes('full_name')) {
      colMap.full_name = colNumber;
    } else if (normalized.includes('lop') || normalized.includes('class')) {
      colMap.class_name = colNumber;
    } else if (normalized.includes('khoa hoc') || normalized.includes('nien khoa') || normalized.includes('course')) {
      colMap.course = colNumber;
    } else if (normalized.includes('email')) {
      colMap.email = colNumber;
    } else if (normalized.includes('so dien thoai') || normalized.includes('sdt') || normalized.includes('phone')) {
      colMap.phone = colNumber;
    } else if (normalized.includes('cccd') || normalized.includes('cmnd') || normalized.includes('identity')) {
      colMap.identity_number = colNumber;
    } else if (normalized.includes('han the') || normalized.includes('expiry')) {
      colMap.membership_expiry = colNumber;
    }
  });

  if (!colMap.student_code || !colMap.full_name) {
    throw new BadRequestError("File Excel thiếu cột bắt buộc 'Mã sinh viên' hoặc 'Họ và tên'");
  }

  const rows: ParsedPatronRow[] = [];
  const studentCodeCounts = new Map<string, number>();
  const emailCounts = new Map<string, number>();
  const identityCounts = new Map<string, number>();

  const getCellValue = (row: ExcelJS.Row, colIdx?: number): string => {
    if (!colIdx) return '';
    const cell = row.getCell(colIdx);
    if (cell.value instanceof Date) {
      return toUtcDateStr(cell.value);
    }
    return normalizeString(cell.text || cell.value);
  };

  for (let r = 2; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const studentCodeRaw = getCellValue(row, colMap.student_code);
    const fullNameRaw = getCellValue(row, colMap.full_name);

    if (!studentCodeRaw && !fullNameRaw) continue;

    const studentCode = studentCodeRaw.trim().toUpperCase();
    const fullName = fullNameRaw.trim();
    const className = getCellValue(row, colMap.class_name) || null;
    const course = getCellValue(row, colMap.course) || null;
    const emailCell = getCellValue(row, colMap.email).toLowerCase();
    const email_explicit = emailCell.length > 0;
    let email = emailCell;
    let phone = getCellValue(row, colMap.phone) || null;
    const identityNumber = getCellValue(row, colMap.identity_number) || null;
    const expiryCell = getCellValue(row, colMap.membership_expiry);

    const errors: string[] = [];

    if (!studentCode) errors.push('missing_field');
    if (!fullName) errors.push('missing_field');

    if (!email && studentCode) {
      email = `${studentCode.toLowerCase()}@library.local`;
    } else if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      errors.push('invalid_email');
    }

    if (phone) {
      phone = phone.replace(/[\s.-]/g, '');
      if (/^[35789]\d{8}$/.test(phone)) {
        phone = `0${phone}`;
      }
      phone = phone.replace(/^\+84/, '0');
      if (!/^0\d{9}$/.test(phone)) {
        errors.push('invalid_phone');
      }
    }

    const expiry_explicit = /^\d{4}-\d{2}-\d{2}$/.test(expiryCell);
    const membershipExpiry = parseExpiry(expiryCell, course);

    if (studentCode) {
      studentCodeCounts.set(studentCode, (studentCodeCounts.get(studentCode) || 0) + 1);
    }
    if (email) {
      emailCounts.set(email, (emailCounts.get(email) || 0) + 1);
    }
    if (identityNumber) {
      identityCounts.set(identityNumber, (identityCounts.get(identityNumber) || 0) + 1);
    }

    rows.push({
      row: r,
      student_code: studentCode,
      full_name: fullName,
      class_name: className,
      course,
      email,
      email_explicit,
      phone,
      identity_number: identityNumber,
      membership_expiry: membershipExpiry,
      expiry_explicit,
      status: errors.length > 0 ? 'error' : 'new',
      errors,
    });
  }

  if (rows.length === 0) {
    throw new BadRequestError('File Excel trống hoặc không có dữ liệu');
  }

  if (rows.length > 2000) {
    throw new BadRequestError('File vượt quá giới hạn 2000 dòng. Vui lòng chia nhỏ file.');
  }

  for (const r of rows) {
    if (r.student_code && (studentCodeCounts.get(r.student_code) || 0) > 1) {
      if (!r.errors.includes('duplicate_in_file')) r.errors.push('duplicate_in_file');
      r.status = 'error';
    }
    if (r.email && (emailCounts.get(r.email) || 0) > 1) {
      if (!r.errors.includes('duplicate_in_file')) r.errors.push('duplicate_in_file');
      r.status = 'error';
    }
    if (r.identity_number && (identityCounts.get(r.identity_number) || 0) > 1) {
      if (!r.errors.includes('duplicate_in_file')) r.errors.push('duplicate_in_file');
      r.status = 'error';
    }
  }

  return rows;
}
