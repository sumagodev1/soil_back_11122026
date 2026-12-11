import { Router } from 'express';
import { authenticate } from '../../middleware/authenticate';
import { authRateLimiter, loginRateLimiter } from '../../middleware/rateLimiter';
import { validate } from '../../middleware/validate';
import { authController } from './auth.controller';
import { changePasswordSchema, forgotPasswordSchema, loginSchema, resetPasswordSchema } from './auth.validator';

/** Mounted at /api/v1/auth */
export const authRouter = Router();

authRouter.post('/login', loginRateLimiter, validate({ body: loginSchema }), authController.login);
authRouter.post('/refresh', authController.refresh);
authRouter.post('/logout', authController.logout);
authRouter.post('/logout-all', authenticate, authController.logoutAll);
authRouter.post('/forgot-password', authRateLimiter, validate({ body: forgotPasswordSchema }), authController.forgotPassword);
authRouter.post('/reset-password', authRateLimiter, validate({ body: resetPasswordSchema }), authController.resetPassword);
authRouter.put('/change-password', authenticate, validate({ body: changePasswordSchema }), authController.changePassword);
