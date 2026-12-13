// Loaded before the app so Sentry can watch requests from the start (see src/lib/sentry.ts).
import { initSentry } from "./lib/sentry.js";

initSentry();
