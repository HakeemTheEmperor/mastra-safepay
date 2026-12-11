import express from "express";
import { buildSafepay } from "./mastra.js";

/**
 * Example webhook server (FR-9).
 *
 * A thin Express endpoint that hands the raw body and headers to the
 * webhook receiver, which verifies, dedupes and resumes the waiting run. The
 * raw body is read as text so the provider's signature check sees exact bytes.
 *
 * Note: this single-process example shares the in-memory stores with the run
 * you start in the same process. For a real cross-process deployment (the dev
 * server in one process, webhooks in another), back the stores with
 * `PostgresLedger` so both processes see the same intents (see README).
 */

const app = buildSafepay({ url: "file:./safepay-demo.db" });
const server = express();

// Capture the exact bytes for signature verification.
server.use(express.text({ type: "*/*" }));

server.post("/webhooks/payments", async (req, res) => {
  const rawBody = typeof req.body === "string" ? req.body : "";
  const headers = req.headers as Record<string, string | undefined>;
  try {
    const result = await app.receiver.handle(rawBody, headers);
    res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    console.error("webhook error", err);
    res.status(500).json({ ok: false, outcome: "error" });
  }
});

server.get("/healthz", (_req, res) => res.json({ ok: true }));

const port = Number(process.env.PORT ?? 4000);
server.listen(port, () => {
  console.log(`safepay webhook server listening on http://localhost:${port}`);
});
