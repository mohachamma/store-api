// Vercel entry point. Vercel looks for a file that imports "hono" and default-exports the app,
// so the import below must stay (it is also what types the export).
import "./instrument.js";
import type { Hono } from "hono";
import { app } from "./app.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const server: Hono<any, any, any> = app;

export default server;
