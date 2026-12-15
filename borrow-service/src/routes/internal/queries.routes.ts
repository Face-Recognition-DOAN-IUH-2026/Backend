import { Router, Request, Response } from 'express';
import { IsNull } from 'typeorm';
import { AppDataSource } from '../../data-source';
import { BorrowRecord } from '../../entities/BorrowRecord';
import { BorrowRepository } from '../../repositories/BorrowRepository';
import { borrowTrustService } from '../../services/BorrowTrustService';
import { lookupPatronByStudentCode, lookupPatronById } from '../../clients/UserServiceClient';

const router = Router();
const records = () => AppDataSource.getRepository(BorrowRecord);

router.get('/overdue', async (_req: Request, res: Response) => {
  try {
    const overdue = await records().createQueryBuilder('record')
      .where('record.status = :status', { status: 'borrowed' })
      .andWhere('record.returnAt IS NULL')
      .andWhere('record.dueAt < :now', { now: new Date() })
      .leftJoinAndSelect('record.book', 'book')
      .orderBy('record.dueAt', 'ASC')
      .getMany();

    const serialized = overdue.map(r => ({
      id: r.id,
      patron_id: r.patronId,
      book_id: r.bookId,
      borrow_at: r.borrowAt,
      due_at: r.dueAt,
      status: r.status,
      shelf_location: r.shelfLocation,
      book: r.book ? {
        id: r.book.id,
        title: r.book.title,
        author: r.book.author,
        isbn: r.book.isbn,
        shelf_location: r.book.shelfLocation,
      } : undefined,
    }));

    res.json(serialized);
  } catch (error) {
    console.error('Error fetching overdue borrows:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.get('/due-soon', async (req: Request, res: Response) => {
  try {
    const daysBefore = parseInt(req.query.days_before as string) || 3;
    const now = new Date();
    const futureDate = new Date(now.getTime() + daysBefore * 24 * 60 * 60 * 1000);

    const dueSoon = await records().createQueryBuilder('record')
      .where('record.status = :status', { status: 'borrowed' })
      .andWhere('record.returnAt IS NULL')
      .andWhere('record.dueAt > :now', { now })
      .andWhere('record.dueAt <= :futureDate', { futureDate })
      .leftJoinAndSelect('record.book', 'book')
      .orderBy('record.dueAt', 'ASC')
      .getMany();

    const trustMap = await borrowTrustService
      .assessBulk(dueSoon.map((r) => r.patronId))
      .catch(() => ({} as Record<string, any>));

    const serialized = dueSoon.map(r => {
      const trust = trustMap[r.patronId];
      return {
        id: r.id,
        patron_id: r.patronId,
        book_id: r.bookId,
        borrow_at: r.borrowAt,
        due_at: r.dueAt,
        status: r.status,
        trust_score: trust?.trust_score,
        trust_level: trust?.trust_level,
        reminder_days_before: trust?.reminder_days_before,
        book: r.book ? {
          id: r.book.id,
          title: r.book.title,
          author: r.book.author,
          isbn: r.book.isbn,
        } : undefined,
      };
    });

    res.json(serialized);
  } catch (error) {
    console.error('Error fetching due-soon borrows:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.get('/patron/:patronId', async (req: Request, res: Response) => {
  const { patronId } = req.params;
  try {
    const activeBorrows = await records().find({
      where: { patronId, status: 'borrowed', returnAt: IsNull() },
      relations: { book: true },
      order: { dueAt: 'ASC' },
    });

    const serialized = activeBorrows.map(r => ({
      id: r.id,
      patron_id: r.patronId,
      book_id: r.bookId,
      borrow_at: r.borrowAt,
      due_at: r.dueAt,
      status: r.status,
      shelf_location: r.shelfLocation,
      book: r.book ? {
        id: r.book.id,
        title: r.book.title,
        author: r.book.author,
        isbn: r.book.isbn,
        shelf_location: r.book.shelfLocation,
      } : undefined,
    }));

    res.json(serialized);
  } catch (error) {
    console.error('Error fetching patron borrows:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.get('/patrons/:studentCode/history', async (req: Request, res: Response) => {
  try {
    const raw = await lookupPatronByStudentCode(req.params.studentCode);
    const patronId = raw.id;
    const statusFilter = req.query.status_filter as string | undefined;
    const borrowRecords = await new BorrowRepository().getBorrowsByPatron(patronId, statusFilter);

    const serialized = borrowRecords.map((r: any) => ({
      id: r.id,
      patron_id: r.patronId,
      patron_name: raw.full_name || raw.fullName || null,
      book_id: r.bookId,
      isbn: r.book?.isbn || '',
      borrow_at: r.borrowAt,
      due_at: r.dueAt,
      return_at: r.returnAt,
      status: r.status,
      shelf_location: r.shelfLocation,
      book: r.book ? {
        id: r.book.id,
        title: r.book.title,
        author: r.book.author,
        isbn: r.book.isbn,
        category: r.book.categories,
        cover_url: r.book.coverUrl,
      } : undefined,
    }));

    res.json(serialized);
  } catch (error) {
    console.error('Error fetching patron history:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.get('/patrons/id/:patronId/history', async (req: Request, res: Response) => {
  try {
    const patron = await lookupPatronById(req.params.patronId);
    if (!patron) {
      res.status(404).json({ detail: 'Patron not found' });
      return;
    }
    const statusFilter = req.query.status_filter as string | undefined;
    const borrowRecords = await new BorrowRepository().getBorrowsByPatron(req.params.patronId, statusFilter);

    const serialized = borrowRecords.map((r: any) => ({
      id: r.id,
      patron_id: r.patronId,
      patron_name: patron.full_name || patron.fullName || null,
      student_code: patron.student_code || patron.studentCode || null,
      book_id: r.bookId,
      isbn: r.book?.isbn || '',
      borrow_at: r.borrowAt,
      due_at: r.dueAt,
      return_at: r.returnAt,
      status: r.status,
      shelf_location: r.shelfLocation,
      book: r.book ? {
        id: r.book.id,
        title: r.book.title,
        author: r.book.author,
        isbn: r.book.isbn,
        category: r.book.categories,
        cover_url: r.book.coverUrl,
      } : undefined,
    }));

    res.json(serialized);
  } catch (error) {
    console.error('Error fetching patron history by ID:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.get('/active-borrowers', async (_req: Request, res: Response) => {
  try {
    const overdue = await records().createQueryBuilder('record')
      .where('record.status = :status', { status: 'borrowed' })
      .andWhere('record.returnAt IS NULL')
      .leftJoinAndSelect('record.book', 'book')
      .getMany();

    const grouped = new Map<string, typeof overdue>();
    overdue.forEach((r) => {
      const list = grouped.get(r.patronId) || [];
      list.push(r);
      grouped.set(r.patronId, list);
    });

    const now = Date.now();
    const items: any[] = [];
    for (const [patronId, patronRecords] of grouped.entries()) {
      items.push({
        patron_id: patronId,
        total_borrowed: patronRecords.length,
        overdue_count: patronRecords.filter((r) => r.dueAt.getTime() < now).length,
      });
    }

    res.json({ items, total: items.length });
  } catch (error) {
    console.error('Error fetching active borrowers:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

export default router;
