import express from 'express';
import request from 'supertest';
import { BorrowRecordRepository } from '../repositories/BorrowRecordRepository';

const mockHasUnpaidFines = jest.fn();
const mockGetOverdueBorrows = jest.fn().mockResolvedValue([]);
const mockCountActiveBorrows = jest.fn().mockResolvedValue(0);
const mockGetActiveBorrow = jest.fn().mockResolvedValue(null);
const mockCreateSlip = jest.fn();

jest.mock('../repositories/BorrowRepository', () => ({
  BorrowRepository: jest.fn().mockImplementation(() => ({
    copies: {
      find: jest.fn().mockResolvedValue([
        {
          id: '11111111-1111-4111-8111-111111111111',
          bookId: '22222222-2222-4222-8222-222222222222',
          barcode: 'LIB-123-001',
          isAvailable: true,
          condition: 'good',
          shelfLocation: 'A1',
        },
      ]),
    },
    books: {
      find: jest.fn().mockResolvedValue([
        {
          id: '22222222-2222-4222-8222-222222222222',
          title: 'Test Book',
          shelfLocation: 'A1',
        },
      ]),
    },
    getActiveBorrow: mockGetActiveBorrow,
    getOverdueBorrows: mockGetOverdueBorrows,
    hasUnpaidFinesForPatron: mockHasUnpaidFines,
    countActiveBorrows: mockCountActiveBorrows,
    createSlip: mockCreateSlip,
  })),
}));

jest.mock('../clients/UserServiceClient', () => ({
  lookupPatronById: jest.fn().mockResolvedValue({ id: 'patron-1', fullName: 'Test Patron' }),
}));

jest.mock('../clients/AccessServiceClient', () => ({
  getPatronRawAccessStatus: jest.fn().mockResolvedValue({ inside: true, isExpired: false }),
  getPatronAccessStatus: jest.fn().mockResolvedValue({ inside: true, isExpired: false }),
}));

jest.mock('../services/ConfigService', () => ({
  configService: {
    getBorrowLimits: jest.fn().mockResolvedValue({
      maxBorrowDays: 14,
      maxBorrowBooks: 3,
      maxBorrowBooksPerSlip: 5,
      maxRenewals: 1,
    }),
  },
}));

jest.mock('../clients/AmqpClient', () => ({
  publishEvent: jest.fn(),
}));

jest.mock('../middlewares/auth', () => ({
  auth: (req: any, _res: any, next: any) => {
    req.user = { id: 'staff-1', email: 'staff@iuh.edu.vn', role: 'staff' };
    next();
  },
  requireRole: () => (req: any, _res: any, next: any) => {
    req.user = { id: 'staff-1', email: 'staff@iuh.edu.vn', role: 'staff' };
    next();
  },
  requireDynamicPermission: () => (req: any, _res: any, next: any) => {
    req.user = { id: 'staff-1', email: 'staff@iuh.edu.vn', role: 'staff' };
    next();
  },
}));

import staffRoutes from '../routes/staff.routes';
import { errorHandler } from '../../../shared/error-handler';

describe('BorrowRecordRepository.hasUnpaidFinesForPatron', () => {
  it('returns true for unpaid overdue fineAmount', async () => {
    const repo = new BorrowRecordRepository({
      find: jest.fn().mockResolvedValue([{ fineAmount: 10000, damageFee: 0, finePaid: false }]),
    } as any);
    await expect(repo.hasUnpaidFinesForPatron('p1')).resolves.toBe(true);
  });

  it('returns true for unpaid damageFee (damaged/lost book)', async () => {
    const repo = new BorrowRecordRepository({
      find: jest.fn().mockResolvedValue([{ fineAmount: 0, damageFee: 35000, finePaid: false }]),
    } as any);
    await expect(repo.hasUnpaidFinesForPatron('p1')).resolves.toBe(true);
  });

  it('returns false when no unpaid records have fees > 0', async () => {
    const repo = new BorrowRecordRepository({
      find: jest.fn().mockResolvedValue([{ fineAmount: 0, damageFee: 0, finePaid: false }]),
    } as any);
    await expect(repo.hasUnpaidFinesForPatron('p1')).resolves.toBe(false);
  });
});

describe('POST /slip/confirm unpaid fine/damage block', () => {
  const app = express();
  app.use(express.json());
  app.use(staffRoutes);
  app.use(errorHandler);

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetOverdueBorrows.mockResolvedValue([]);
    mockCountActiveBorrows.mockResolvedValue(0);
    mockGetActiveBorrow.mockResolvedValue(null);
  });

  it('returns 409 and blocks borrow when patron has unpaid fines or damage fees', async () => {
    mockHasUnpaidFines.mockResolvedValue(true);

    const res = await request(app).post('/slip/confirm').send({
      patron_id: 'patron-1',
      items: [
        {
          barcode: 'LIB-123-001',
          book_id: '22222222-2222-4222-8222-222222222222',
          copy_id: '11111111-1111-4111-8111-111111111111',
        },
      ],
    });

    expect(res.status).toBe(409);
    expect(mockHasUnpaidFines).toHaveBeenCalledWith('patron-1');
    expect(mockCreateSlip).not.toHaveBeenCalled();
  });
});
