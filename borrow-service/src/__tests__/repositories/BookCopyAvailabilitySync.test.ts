import { BookCopyRepository } from '../../repositories/BookCopyRepository';

describe('BookCopyRepository - availability sync & getAvailableCopy', () => {
  const createMocks = () => {
    const copies = {
      findOne: jest.fn(),
      find: jest.fn(),
      create: jest.fn((v) => v),
      save: jest.fn(async (v) => v),
      count: jest.fn(),
    };
    const books = {
      findOne: jest.fn(),
      save: jest.fn(async (v) => v),
    };
    return { copies, books, repo: new BookCopyRepository(copies as any, books as any) };
  };

  it('filters getAvailableCopy by condition IN (new, good) and status=available', async () => {
    const { copies, repo } = createMocks();
    copies.findOne.mockResolvedValue({ id: 'c1', status: 'available', isAvailable: true, condition: 'good' });

    const res = await repo.getAvailableCopy('book-1');

    expect(res?.id).toBe('c1');
    expect(copies.findOne).toHaveBeenCalledWith({
      where: {
        bookId: 'book-1',
        isAvailable: true,
        status: 'available',
        condition: expect.objectContaining({ _value: ['new', 'good'] }),
      },
      order: { createdAt: 'ASC' },
    });
  });

  it('syncs books.isAvailable=true when createCopy adds an available copy', async () => {
    const { copies, books, repo } = createMocks();
    const book = { id: 'book-1', isAvailable: false };
    copies.count.mockResolvedValue(1);
    books.findOne.mockResolvedValue(book);

    await repo.createCopy('book-1', 'LIB-123-001');

    expect(book.isAvailable).toBe(true);
    expect(books.save).toHaveBeenCalledWith(book);
  });

  it('syncs books.isAvailable=true when updateCopy restores status to available', async () => {
    const { copies, books, repo } = createMocks();
    const copy = { id: 'c1', bookId: 'book-1', status: 'maintenance', isAvailable: false, condition: 'good' };
    const book = { id: 'book-1', isAvailable: false };
    copies.findOne.mockResolvedValue(copy);
    copies.count.mockResolvedValue(1);
    books.findOne.mockResolvedValue(book);

    await repo.updateCopy('c1', { status: 'available' });

    expect(copy.isAvailable).toBe(true);
    expect(book.isAvailable).toBe(true);
    expect(books.save).toHaveBeenCalledWith(book);
  });

  it('syncs books.isAvailable=true when createCopiesBatchWithSkip adds copies', async () => {
    const { copies, books, repo } = createMocks();
    const book = { id: 'book-1', isAvailable: false };
    copies.find.mockResolvedValue([]);
    copies.count.mockResolvedValue(2);
    books.findOne.mockResolvedValue(book);

    await repo.createCopiesBatchWithSkip('book-1', ['LIB-1-001', 'LIB-1-002']);

    expect(book.isAvailable).toBe(true);
    expect(books.save).toHaveBeenCalledWith(book);
  });
});
