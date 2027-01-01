import jwt from 'jsonwebtoken';
import { User } from '../models/User.js';

export async function requiredAuth(req,res,next) {
    try {
        const token = req.cookies?.token;
        if(!token){
            return res.status(401).json({error: "Authentication required"});
        }
        const decoded = jwt.verify(token,process.env.JWT_SECRET)
        const user = await User.findById(decoded.userId).select("-passwordHash")

        if(!user){
            return res.status(404).json({error: "User not found"})
        }
        req.user = user;
        next();
    } catch (error) {
        return res.status(401).json({error:"Invalid or expired token"})
    }
}