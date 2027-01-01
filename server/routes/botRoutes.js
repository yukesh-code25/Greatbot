import { Router } from "express";
import { createBot, deleteBot, getBot, listBots } from "../controllers/botController.js";
import { requiredAuth } from "../middleware/auth.js";

const botRouter = Router()

botRouter.use(requiredAuth)

botRouter.get("/", listBots);
botRouter.post("/", createBot);
botRouter.get("/:id",getBot);
botRouter.delete("/:id", deleteBot);

export default botRouter;