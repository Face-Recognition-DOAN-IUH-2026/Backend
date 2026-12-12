import { Router, Request, Response } from 'express';
import { WaitlistRepository } from '../../repositories/WaitlistRepository';

const router = Router();

router.get('/book/:bookId/waitlist', async (req: Request, res: Response) => {
  try {
    const { bookId } = req.params;
    const entries = await new WaitlistRepository().getWaitlistByBook(bookId);
    res.json(entries.map(e => ({
      id: e.id,
      book_id: e.bookId,
      patron_id: e.patronId,
      status: e.status,
      notified_at: e.notifiedAt,
      created_at: e.createdAt,
    })));
  } catch (error) {
    console.error('Error fetching waitlist:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.patch('/waitlist/batch-notify', async (req: Request, res: Response) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ detail: 'ids array is required' });
      return;
    }
    await new WaitlistRepository().markNotified(ids);
    res.json({ success: true, notified: ids.length });
  } catch (error) {
    console.error('Error marking waitlist notified:', error);
    res.status(500).json({ detail: 'Internal server error' });
  }
});

router.get('/waitlist/expired', async (_req: Request, res: Response) => {
  // Deprecated: FIFO waitlist reservation hold replaced by availability alert broadcasts (no expired holds)
  res.json([]);
});

router.post('/waitlist/advance/:id', async (req: Request, res: Response) => {
  // Deprecated: FIFO waitlist advancement replaced by availability alert broadcasts
  const { id } = req.params;
  res.json({ expired: id, next: null });
});

export default router;
