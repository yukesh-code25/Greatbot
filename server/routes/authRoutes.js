import {Router} from 'express';
import { login, logout, me, signup } from '../controllers/authController.js';
import { requiredAuth } from '../middleware/auth.js';

const authRouter = Router();

authRouter.post("/signup", signup)
authRouter.post("/login", login)
authRouter.post("/logout", requiredAuth, logout)
authRouter.get("/me", requiredAuth, me)

export default authRouter;