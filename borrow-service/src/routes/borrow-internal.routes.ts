import { Router } from 'express';
import { config } from '../config';
import { createInternalAuth } from '../../../shared/auth';
import queriesRouter from './internal/queries.routes';
import booksRouter from './internal/books.routes';
import operationsRouter from './internal/operations.routes';
import waitlistRouter from './internal/waitlist.routes';

const internalAuth = createInternalAuth({
  serviceName: 'borrow-service',
  jwtSecret: config.serviceJwtSecret,
});

const router = Router();
router.use(internalAuth);

router.use(queriesRouter);
router.use(booksRouter);
router.use(operationsRouter);
router.use(waitlistRouter);

export default router;
