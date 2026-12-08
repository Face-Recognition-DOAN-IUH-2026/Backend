import { Router } from 'express';
import multer from 'multer';
import { userController } from '../controllers';
import { createAuth, requireDynamicPermission } from '../../../shared/auth';
import { config } from '../config';

const auth = createAuth({
  jwtSecret: config.jwtSecret,
  jwtAudience: config.jwtAudience,
  jwtIssuer: config.jwtIssuer,
});

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

const router = Router();

router.get('/', auth, requireDynamicPermission('settings', 'read'), (req, res) => userController.getAll(req, res));

router.get('/me', auth, (req, res) => userController.getMe(req, res));

router.get('/:id', auth, (req, res) => userController.getById(req, res));

router.put('/:id/access-status', auth, requireDynamicPermission('settings', 'update'), (req, res) => userController.updateAccessStatus(req, res));

router.put('/:id', auth, requireDynamicPermission('settings', 'update'), (req, res) => userController.adminUpdateUser(req, res));

router.put('/:id/restore', auth, requireDynamicPermission('settings', 'update'), (req, res) => userController.restore(req, res));

router.delete('/:id', auth, requireDynamicPermission('settings', 'delete'), (req, res) => userController.delete(req, res));

router.post('/me/avatar', auth, upload.single('avatar'), (req, res) => userController.uploadAvatar(req, res));

router.delete('/me/avatar', auth, (req, res) => userController.deleteAvatar(req, res));

router.put('/me/profile', auth, (req, res) => userController.updateProfile(req, res));

router.post('/me/password/request-otp', auth, (req, res) => userController.requestPasswordChangeOtp(req, res));
router.put('/me/password', auth, (req, res) => userController.changePassword(req, res));

router.post('/me/email/request-otp', auth, (req, res) => userController.requestEmailChangeOtp(req, res));

router.put('/me/email', auth, (req, res) => userController.verifyAndChangeEmail(req, res));

export default router;