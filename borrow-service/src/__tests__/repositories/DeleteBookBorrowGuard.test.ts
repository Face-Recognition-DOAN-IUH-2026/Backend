import express from 'express';
import request from 'supertest';

const mockRepositories: Record<string, any> = {};

jest.mock('../../data-source', () => ({
  AppDataSource: {
    getRepository: jest.fn((entity: any) => {
      const name = typeof entity === 'string' ? entity : entity?.name;
      if (!mockRepositories[name]) {
        mockRepositories[name] = {
          findOne: jest.fn(),
          find: jest.fn(),
          count: jest.fn(),
          save: jest.fn(),
          remove: jest.fn(),
          delete: jest.fn(),
          createQueryBuilder: jest.fn(),
        };
      }
      return mockRepositories[name];
    }),
    transaction: jest.fn(async (cb: any) => cb({ getRepository: (e: any) => mockRepositories[typeof e === 'string' ? e : e?.name] })),
  },
}));

jest.mock('../../middlewares/auth', () => ({
  auth: (_req: any, _res: any, next: any) => next(),
  requireRole: () => (_req: any, _res: any, next: any) => next(),
  requireDynamicPermission: () => (_req: any, _res: any, next: any) => next(),
}));

import { BorrowRepository } from '../../repositories/BorrowRepository';
import { HttpError } from '../../../../shared/error-handler';
import bookRoutes from '../../routes/book.routes';

function makeSelectQb(rows: any[]) {
  const qb: any = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(rows),
  };
  return qb;
}

function makeDeleteQb() {
  return {
    delete: jest.fn().mockReturnThis(),
    from: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    execute: jest.fn().mockResolvedValue({ affected: 1 }),
  };
}

describe('DeleteBookBorrowGuard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of Object.keys(mockRepositories)) {
      mockRepositories[key].findOne.mockReset();
      mockRepositories[key].find.mockReset();
      mockRepositories[key].count.mockReset();
      mockRepositories[key].save.mockReset();
      mockRepositories[key].remove.mockReset();
      mockRepositories[key].delete.mockReset();
      mockRepositories[key].createQueryBuilder.mockReset();
    }
  });

  it('blocks deleteBookAndCopies with 409 when active borrow_records exist', async () => {
    const repo = new BorrowRepository();
    mockRepositories['BorrowRecord'].createQueryBuilder.mockReturnValue(
      makeSelectQb([{ bookId: 'book-1' }]),
    );
    mockRepositories['BookCopy'].createQueryBuilder.mockReturnValue(makeSelectQb([]));

    await expect(repo.deleteBookAndCopies('book-1')).rejects.toThrow(HttpError);
    await expect(repo.deleteBookAndCopies('book-1')).rejects.toMatchObject({ statusCode: 409 });
    expect(mockRepositories['Book'].delete).not.toHaveBeenCalled();
    expect(mockRepositories['BookCopy'].delete).not.toHaveBeenCalled();
  });

  it('blocks deleteBookAndCopies with 409 when book_copies has status borrowed', async () => {
    const repo = new BorrowRepository();
    mockRepositories['BorrowRecord'].createQueryBuilder.mockReturnValue(makeSelectQb([]));
    mockRepositories['BookCopy'].createQueryBuilder.mockReturnValue(
      makeSelectQb([{ bookId: 'book-1' }]),
    );

    await expect(repo.deleteBookAndCopies('book-1')).rejects.toMatchObject({ statusCode: 409 });
    expect(mockRepositories['Book'].delete).not.toHaveBeenCalled();
  });

  it('deletes only unborrowed books in bulkDeleteBooks and reports blocked ones', async () => {
    const repo = new BorrowRepository();
    const deleteRecordQb = makeDeleteQb();
    const deleteCopyQb = makeDeleteQb();
    const deleteBookQb = makeDeleteQb();

    mockRepositories['BorrowRecord'].createQueryBuilder
      .mockReturnValueOnce(makeSelectQb([{ bookId: 'book-borrowed' }]))
      .mockReturnValueOnce(deleteRecordQb);
    mockRepositories['BookCopy'].createQueryBuilder
      .mockReturnValueOnce(makeSelectQb([]))
      .mockReturnValueOnce(deleteCopyQb);
    mockRepositories['Book'].createQueryBuilder.mockReturnValueOnce(deleteBookQb);

    const res = await repo.bulkDeleteBooks(['book-borrowed', 'book-free']);

    expect(res.deleted).toBe(1);
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0]).toContain('book-borrowed');
    expect(mockRepositories['Book'].delete).toHaveBeenCalledWith(['book-free']);
  });

  it('returns deleted=0 without deleting anything when all books in bulkDeleteBooks are borrowed', async () => {
    const repo = new BorrowRepository();
    mockRepositories['BorrowRecord'].createQueryBuilder.mockReturnValue(
      makeSelectQb([{ bookId: 'book-1' }]),
    );
    mockRepositories['BookCopy'].createQueryBuilder.mockReturnValue(makeSelectQb([]));

    const res = await repo.bulkDeleteBooks(['book-1']);

    expect(res.deleted).toBe(0);
    expect(res.errors).toHaveLength(1);
    expect(mockRepositories['Book'].createQueryBuilder).not.toHaveBeenCalled();
  });

  it('blocks disposeCopy with 409 when copy.status is borrowed, and syncs book.isAvailable for unborrowed copy', async () => {
    const repo = new BorrowRepository();
    mockRepositories['BookCopy'].findOne.mockResolvedValueOnce({
      id: 'copy-borrowed',
      bookId: 'book-1',
      status: 'borrowed',
    });

    await expect(repo.disposeCopy('copy-borrowed')).rejects.toMatchObject({ statusCode: 409 });

    mockRepositories['BookCopy'].findOne.mockResolvedValueOnce({
      id: 'copy-free',
      bookId: 'book-1',
      status: 'available',
    });
    mockRepositories['BorrowRecord'].count.mockResolvedValueOnce(0);
    mockRepositories['BorrowRecord'].find.mockResolvedValueOnce([]);
    mockRepositories['BookCopy'].remove.mockResolvedValueOnce({});
    mockRepositories['BookCopy'].count.mockResolvedValueOnce(0);
    const bookEntity = { id: 'book-1', isAvailable: true };
    mockRepositories['Book'].findOne.mockResolvedValueOnce(bookEntity);
    mockRepositories['Book'].save.mockResolvedValueOnce({ ...bookEntity, isAvailable: false });

    const disposed = await repo.disposeCopy('copy-free');
    expect(disposed).toEqual({ detached: 0 });
    expect(bookEntity.isAvailable).toBe(false);
    expect(mockRepositories['Book'].save).toHaveBeenCalledWith(bookEntity);
  });

  it('POST /books/delete returns 409 when all requested books are blocked', async () => {
    const app = express();
    app.use(express.json());
    app.use('/borrow', bookRoutes);

    mockRepositories['BorrowRecord'].createQueryBuilder.mockReturnValue(
      makeSelectQb([{ bookId: '11111111-1111-4111-8111-111111111111' }]),
    );
    mockRepositories['BookCopy'].createQueryBuilder.mockReturnValue(makeSelectQb([]));

    const res = await request(app)
      .post('/borrow/books/delete')
      .send({ book_ids: ['11111111-1111-4111-8111-111111111111'] });

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(res.body.deleted).toBe(0);
    expect(res.body.error).toContain('11111111-1111-4111-8111-111111111111');
  });
});
