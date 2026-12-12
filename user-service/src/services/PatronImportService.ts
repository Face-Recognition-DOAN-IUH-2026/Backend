import ExcelJS from 'exceljs';
import bcrypt from 'bcryptjs';
import { In, Repository } from 'typeorm';
import { User, UserRole } from '../entities/User.entity';
import { PatronRepository } from '../repositories/PatronRepository';
import { toUtcDateStr } from '../../../shared/utils/date';
import {
  ParsedPatronRow,
  ImportPreviewResult,
  ImportErrorItem,
  ImportExecuteResult,
  mapDbError,
  buildPatronImportTemplate,
} from './patron-import/helpers';
import { parsePatronWorkbook } from './patron-import/parser';

export type { ParsedPatronRow, ImportPreviewResult, ImportErrorItem, ImportExecuteResult };

interface ExistingUserMaps {
  existingByCode: Map<string, User>;
  existingByEmail: Map<string, User>;
  existingByIdentity: Map<string, User>;
  existingByCard: Map<string, User>;
}

export class PatronImportService {
  /** Khởi tạo dịch vụ nhập độc giả từ Excel với repository độc giả và repository người dùng. */
  constructor(
    private patronRepo: PatronRepository,
    private userRepo: Repository<User>,
  ) {}

  /** Generates sample import Excel template */
  async generateTemplate(): Promise<ExcelJS.Workbook> {
    return buildPatronImportTemplate();
  }

  /** Batch-load existing users matching any key in the parsed rows to avoid N+1 queries. */
  private async loadExistingUserMaps(rows: ParsedPatronRow[]): Promise<ExistingUserMaps> {
    const studentCodes = rows.map((r) => r.student_code).filter(Boolean);
    const emails = rows.map((r) => r.email).filter(Boolean);
    const identities = rows.map((r) => r.identity_number).filter(Boolean) as string[];
    const cards = rows.map((r) => `THV-${r.student_code}`).filter(Boolean);

    const conditions: any[] = [];
    if (studentCodes.length) conditions.push({ studentCode: In(studentCodes) });
    if (emails.length) conditions.push({ email: In(emails) });
    if (identities.length) conditions.push({ identityNumber: In(identities) });
    if (cards.length) conditions.push({ cardNumber: In(cards) });

    const existingUsers = conditions.length > 0 ? await this.userRepo.find({ where: conditions }) : [];

    const existingByCode = new Map<string, User>();
    const existingByEmail = new Map<string, User>();
    const existingByIdentity = new Map<string, User>();
    const existingByCard = new Map<string, User>();

    for (const u of existingUsers) {
      if (u.studentCode) existingByCode.set(u.studentCode, u);
      if (u.email) existingByEmail.set(u.email.toLowerCase(), u);
      if (u.identityNumber) existingByIdentity.set(u.identityNumber, u);
      if (u.cardNumber) existingByCard.set(u.cardNumber, u);
    }

    return { existingByCode, existingByEmail, existingByIdentity, existingByCard };
  }

  /** Preview up to 100 rows with batch DB conflict resolution */
  async preview(buffer: Buffer): Promise<ImportPreviewResult> {
    const rows = await parsePatronWorkbook(buffer);
    const previewRows = rows.slice(0, 100);
    const { existingByCode, existingByEmail, existingByIdentity, existingByCard } =
      await this.loadExistingUserMaps(previewRows);

    for (const r of previewRows) {
      if (r.errors.length > 0) {
        r.status = 'error';
        continue;
      }

      if (existingByCode.has(r.student_code)) {
        r.status = 'exists';
        continue;
      }

      const emailUser = existingByEmail.get(r.email);
      if (emailUser && emailUser.studentCode !== r.student_code) {
        r.status = 'error';
        r.errors.push('duplicate_email');
        continue;
      }

      if (r.identity_number) {
        const idUser = existingByIdentity.get(r.identity_number);
        if (idUser && idUser.studentCode !== r.student_code) {
          r.status = 'error';
          r.errors.push('duplicate_identity');
          continue;
        }
      }

      const cardUser = existingByCard.get(`THV-${r.student_code}`);
      if (cardUser && cardUser.studentCode !== r.student_code) {
        r.status = 'error';
        r.errors.push('card_conflict');
        continue;
      }

      r.status = 'new';
    }

    let countNew = 0;
    let countExists = 0;
    let countError = 0;

    for (const r of previewRows) {
      if (r.status === 'new') countNew++;
      else if (r.status === 'exists') countExists++;
      else countError++;
    }

    return {
      total_rows: rows.length,
      preview: previewRows,
      summary: {
        new: countNew,
        exists: countExists,
        error: countError,
      },
    };
  }

  /** Execute batch patron import with per-row fault isolation */
  async execute(buffer: Buffer, mode: 'skip' | 'update' = 'skip'): Promise<ImportExecuteResult> {
    const rows = await parsePatronWorkbook(buffer);
    const { existingByCode, existingByEmail, existingByIdentity, existingByCard } =
      await this.loadExistingUserMaps(rows);

    let imported = 0;
    let updated = 0;
    let skipped = 0;
    const errors: ImportErrorItem[] = [];

    const defaultPasswordHash = await bcrypt.hash('11111111', 10);
    const today = toUtcDateStr();

    for (const r of rows) {
      if (r.errors.length > 0) {
        errors.push({
          row: r.row,
          student_code: r.student_code,
          code: r.errors[0],
          message: `Lỗi dòng ${r.row}: ${r.errors.join(', ')}`,
        });
        continue;
      }

      const existingPatron = existingByCode.get(r.student_code);

      if (existingPatron) {
        if (mode === 'skip') {
          skipped++;
          continue;
        }

        try {
          const patch: Record<string, string | null> = {};
          if (r.class_name !== null) patch.className = r.class_name;
          if (r.course !== null) patch.course = r.course;
          if (r.phone !== null) patch.phone = r.phone;
          if (r.email_explicit) patch.email = r.email;
          if (r.expiry_explicit) patch.membershipExpiry = r.membership_expiry;
          await this.patronRepo.update(existingPatron.id, patch);
          updated++;
        } catch (err: any) {
          const mapped = mapDbError(err, 'update_failed');
          errors.push({
            row: r.row,
            student_code: r.student_code,
            code: mapped.code,
            message: mapped.message,
          });
        }
        continue;
      }

      const emailUser = existingByEmail.get(r.email);
      if (emailUser && emailUser.studentCode !== r.student_code) {
        errors.push({
          row: r.row,
          student_code: r.student_code,
          code: 'duplicate_email',
          message: `Email ${r.email} đã được sử dụng bởi người dùng khác`,
        });
        continue;
      }

      if (r.identity_number) {
        const idUser = existingByIdentity.get(r.identity_number);
        if (idUser && idUser.studentCode !== r.student_code) {
          errors.push({
            row: r.row,
            student_code: r.student_code,
            code: 'duplicate_identity',
            message: `CCCD ${r.identity_number} đã được sử dụng`,
          });
          continue;
        }
      }

      const cardUser = existingByCard.get(`THV-${r.student_code}`);
      if (cardUser && cardUser.studentCode !== r.student_code) {
        errors.push({
          row: r.row,
          student_code: r.student_code,
          code: 'card_conflict',
          message: `Thẻ THV-${r.student_code} đã tồn tại trong hệ thống`,
        });
        continue;
      }

      try {
        const newPatron = await this.patronRepo.create({
          studentCode: r.student_code,
          fullName: r.full_name,
          email: r.email,
          passwordHash: defaultPasswordHash,
          role: UserRole.PATRON,
          className: r.class_name,
          course: r.course,
          phone: r.phone,
          identityNumber: r.identity_number,
          cardNumber: `THV-${r.student_code}`,
          issueDate: today,
          membershipExpiry: r.membership_expiry,
          status: 'active',
          currentStatus: 'outside',
          passwordAutoGenerated: true,
        });

        try {
          const { amqpClient } = require('../clients/AmqpClient');
          if (amqpClient && typeof amqpClient.publish === 'function') {
            amqpClient.publish('user.registered', {
              userId: newPatron.id,
              email: newPatron.email,
              fullName: newPatron.fullName,
              studentCode: newPatron.studentCode,
              cardNumber: newPatron.cardNumber,
              status: newPatron.status,
            }).catch(() => {});
          }
        } catch {
          // AMQP publish failure is non-blocking
        }

        existingByCode.set(r.student_code, newPatron);
        existingByEmail.set(r.email.toLowerCase(), newPatron);
        if (r.identity_number) existingByIdentity.set(r.identity_number, newPatron);
        existingByCard.set(`THV-${r.student_code}`, newPatron);

        imported++;
      } catch (err: any) {
        const mapped = mapDbError(err, 'create_failed');
        errors.push({
          row: r.row,
          student_code: r.student_code,
          code: mapped.code,
          message: mapped.message,
        });
      }
    }

    return {
      total_rows: rows.length,
      imported,
      updated,
      skipped,
      errors,
    };
  }
}
