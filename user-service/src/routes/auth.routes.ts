import { Router } from 'express';
import { authController } from '../controllers';
import { createAuth, requireRole } from '../../../shared/auth';
import { config } from '../config';

const router = Router();

const auth = createAuth({
  jwtSecret: config.jwtSecret,
  jwtAudience: config.jwtAudience,
  jwtIssuer: config.jwtIssuer,
});

router.post('/register', auth, requireRole('admin', 'staff'), (req, res) => authController.register(req, res));

router.post('/login', (req, res) => authController.login(req, res));

router.post('/refresh', (req, res) => authController.refresh(req, res));

router.post('/logout', (req, res) => authController.logout(req, res));

router.post('/forgot-password', (req, res) => authController.forgotPassword(req, res));

router.post('/verify-reset-code', (req, res) => authController.verifyResetCode(req, res));

router.post('/reset-password', (req, res) => authController.resetPassword(req, res));

router.post('/verify-email', (req, res) => authController.verifyEmail(req, res));

router.post('/resend-verification', (req, res) => authController.resendVerification(req, res));

router.post('/correct-email/request-otp', (req, res) => authController.requestEmailCorrection(req, res));

router.post('/correct-email/verify', (req, res) => authController.verifyEmailCorrection(req, res));

export default router;