import { Router } from 'express';
import multer from 'multer';
import { patronController } from '../controllers';
import { BadRequestError } from '../errors';
import { createAuth, requireDynamicPermission } from '../../../shared/auth';
import { requireRole } from '../../../shared/auth';
import { config } from '../config';

const auth = createAuth({
  jwtSecret: config.jwtSecret,
  jwtAudience: config.jwtAudience,
  jwtIssuer: config.jwtIssuer,
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    // Only modern OOXML workbooks: ExcelJS cannot parse legacy BIFF (.xls)
    const isExcel =
      file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      file.originalname.toLowerCase().endsWith('.xlsx');
    if (isExcel) {
      cb(null, true);
    } else {
      cb(new BadRequestError('Chỉ hỗ trợ file Excel (.xlsx)'));
    }
  },
});

const router = Router();

router.get('/template', auth, requireDynamicPermission('patrons', 'create'), (req, res) =>
  patronController.getTemplate(req, res),
);

router.post(
  '/import/preview',
  auth,
  requireDynamicPermission('patrons', 'create'),
  upload.single('file'),
  (req, res) => patronController.previewImport(req, res),
);

router.post(
  '/import',
  auth,
  requireDynamicPermission('patrons', 'create'),
  upload.single('file'),
  (req, res) => patronController.executeImport(req, res),
);

router.post('/login', (req, res) => patronController.login(req, res));

router.get('/me', auth, (req, res) => patronController.getMe(req, res));

router.get('/search', auth, (req, res) => patronController.search(req, res));

router.get('/lookup', auth, requireRole('admin', 'staff'), (req, res) => patronController.lookup(req, res));

router.get('/active', auth, (req, res) => patronController.getActive(req, res));

router.get('/stats', auth, (req, res) => patronController.getStats(req, res));

router.get('/:id', auth, (req, res) => patronController.getById(req, res));

router.post('/', auth, requireDynamicPermission('patrons', 'create'), (req, res) => patronController.create(req, res));

router.put('/:id', auth, requireDynamicPermission('patrons', 'update'), (req, res) => patronController.update(req, res));

router.put('/:id/password', auth, (req, res) => patronController.changePassword(req, res));

router.put('/:id/restore', auth, requireDynamicPermission('patrons', 'update'), (req, res) => patronController.restore(req, res));

router.post('/:id/card/suspend', auth, requireDynamicPermission('patrons', 'delete'), (req, res) => patronController.suspendCard(req, res));

router.post('/:id/card/renew', auth, requireDynamicPermission('patrons', 'update'), (req, res) => patronController.renewCard(req, res));

router.post('/:id/card/lost', auth, (req, res) => patronController.reportLostCard(req, res));

router.delete('/:id', auth, requireDynamicPermission('patrons', 'delete'), (req, res) => patronController.delete(req, res));

export default router;
