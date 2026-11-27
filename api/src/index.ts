import { randomUUID } from "node:crypto";
import express, { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import multer from "multer";
import { z } from "zod";
import { Pool } from "pg";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import amqp, { ChannelModel, ConfirmChannel } from "amqplib";

const port = Number(process.env.PORT ?? 3000);
const bucket = process.env.S3_BUCKET ?? "workflow-documents";
const queueName = "document.processing";
const uploadLimit = Number(process.env.MAX_UPLOAD_MB ?? 15) * 1024 * 1024;
const allowedTypes = ["cv", "invoice", "contract"] as const;
const allowedExtensions = new Set([".txt", ".pdf"]);
const defaultRules = {
  cv: { confidence_threshold: 0.7, min_text_chars: 40, require_email: true },
  invoice: {
    confidence_threshold: 0.7,
    min_text_chars: 40,
    require_invoice_number: true,
    require_amount: true,
    auto_approve_limit: 10000,
  },
  contract: {
    confidence_threshold: 0.7,
    min_text_chars: 40,
    require_expiration_date: true,
    require_future_expiration: true,
  },
};

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const s3 = new S3Client({
  region: process.env.S3_REGION ?? "us-east-1",
  endpoint: process.env.S3_ENDPOINT,
  forcePathStyle: process.env.S3_FORCE_PATH_STYLE !== "false",
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY ?? "workflow-access-key",
    secretAccessKey: process.env.S3_SECRET_KEY ?? "workflow-secret-key",
  },
});

let brokerConnection: ChannelModel;
let channel: ConfirmChannel;

async function initialize() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS documents (
      id UUID PRIMARY KEY,
      filename TEXT NOT NULL,
      document_type TEXT NOT NULL CHECK (document_type IN ('cv', 'invoice', 'contract')),
      storage_key TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      extracted_data JSONB,
      findings JSONB NOT NULL DEFAULT '[]'::jsonb,
      confidence DOUBLE PRECISION,
      field_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
      agent_summary TEXT,
      agent_model TEXT,
      processing_error TEXT,
      processing_attempts INTEGER NOT NULL DEFAULT 0,
      decision_note TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pool.query(`
    ALTER TABLE documents
      ADD COLUMN IF NOT EXISTS field_evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS agent_summary TEXT,
      ADD COLUMN IF NOT EXISTS agent_model TEXT,
      ADD COLUMN IF NOT EXISTS processing_error TEXT,
      ADD COLUMN IF NOT EXISTS processing_attempts INTEGER NOT NULL DEFAULT 0
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workflow_rules (
      document_type TEXT PRIMARY KEY CHECK (document_type IN ('cv', 'invoice', 'contract')),
      configuration JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  for (const [documentType, configuration] of Object.entries(defaultRules)) {
    await pool.query(
      `INSERT INTO workflow_rules (document_type, configuration)
       VALUES ($1, $2) ON CONFLICT (document_type) DO NOTHING`,
      [documentType, JSON.stringify(configuration)],
    );
  }

  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch (error) {
    const statusCode = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
    if (statusCode !== 404 && (error as { name?: string }).name !== "NotFound") {
      throw error;
    }
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  }

  brokerConnection = await amqp.connect(process.env.AMQP_URL ?? "amqp://localhost");
  channel = await brokerConnection.createConfirmChannel();
  await channel.assertQueue(queueName, { durable: true });
}

const app = express();
app.use(helmet());
app.use(express.json({ limit: "32kb" }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: uploadLimit, files: 1 },
  fileFilter: (_request, file, callback) => {
    const extension = file.originalname.toLowerCase().slice(file.originalname.lastIndexOf("."));
    if (!allowedExtensions.has(extension)) {
      callback(new Error("Solo se permiten documentos PDF o TXT."));
      return;
    }
    callback(null, true);
  },
});

app.get("/api/health", async (_request, response, next) => {
  try {
    await pool.query("SELECT 1");
    response.json({ status: "ok" });
  } catch (error) {
    next(error);
  }
});

app.get("/api/documents", async (_request, response, next) => {
  try {
    const result = await pool.query(
      `SELECT id, filename, document_type, status, extracted_data, findings,
              confidence, field_evidence, agent_summary, agent_model,
              processing_error, processing_attempts, decision_note, created_at, updated_at
       FROM documents ORDER BY created_at DESC LIMIT 100`,
    );
    response.json(result.rows);
  } catch (error) {
    next(error);
  }
});

app.get("/api/rules", async (_request, response, next) => {
  try {
    const result = await pool.query(
      "SELECT document_type, configuration, updated_at FROM workflow_rules ORDER BY document_type",
    );
    response.json(Object.fromEntries(
      result.rows.map((row) => [row.document_type, row.configuration]),
    ));
  } catch (error) {
    next(error);
  }
});

const ruleSchemas = {
  cv: z.object({
    confidence_threshold: z.number().min(0.5).max(1),
    min_text_chars: z.number().int().min(1).max(10000),
    require_email: z.boolean(),
  }),
  invoice: z.object({
    confidence_threshold: z.number().min(0.5).max(1),
    min_text_chars: z.number().int().min(1).max(10000),
    require_invoice_number: z.boolean(),
    require_amount: z.boolean(),
    auto_approve_limit: z.number().positive().max(1000000000),
  }),
  contract: z.object({
    confidence_threshold: z.number().min(0.5).max(1),
    min_text_chars: z.number().int().min(1).max(10000),
    require_expiration_date: z.boolean(),
    require_future_expiration: z.boolean(),
  }),
};

app.put("/api/rules/:documentType", async (request, response, next) => {
  const documentType = request.params.documentType;
  if (!Object.hasOwn(ruleSchemas, documentType)) {
    response.status(404).json({ error: "Tipo de documento no válido." });
    return;
  }
  const schema = ruleSchemas[documentType as keyof typeof ruleSchemas];
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "La configuración de reglas no es válida." });
    return;
  }
  try {
    await pool.query(
      `UPDATE workflow_rules SET configuration = $2, updated_at = NOW()
       WHERE document_type = $1`,
      [documentType, JSON.stringify(parsed.data)],
    );
    response.json({ document_type: documentType, configuration: parsed.data });
  } catch (error) {
    next(error);
  }
});

app.get("/api/documents/:id", async (request, response, next) => {
  try {
    const result = await pool.query(
      `SELECT id, filename, document_type, status, extracted_data, findings,
              confidence, field_evidence, agent_summary, agent_model,
              processing_error, processing_attempts, decision_note, created_at, updated_at
       FROM documents WHERE id = $1`,
      [request.params.id],
    );
    if (result.rowCount === 0) {
      response.status(404).json({ error: "Documento no encontrado." });
      return;
    }
    response.json(result.rows[0]);
  } catch (error) {
    next(error);
  }
});

app.post("/api/documents", upload.single("file"), async (request, response, next) => {
  const parsedType = z.enum(allowedTypes).safeParse(request.body.documentType);
  if (!parsedType.success || !request.file) {
    response.status(400).json({ error: "Selecciona un tipo de documento y un archivo PDF o TXT." });
    return;
  }

  const id = randomUUID();
  const safeFilename = request.file.originalname.replace(/[^\w.\-() ]/g, "_").slice(0, 180);
  const storageKey = `${id}/${safeFilename}`;
  try {
    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: storageKey,
      Body: request.file.buffer,
      ContentType: request.file.mimetype,
    }));

    await pool.query(
      `INSERT INTO documents (id, filename, document_type, storage_key)
       VALUES ($1, $2, $3, $4)`,
      [id, safeFilename, parsedType.data, storageKey],
    );

    channel.sendToQueue(
      queueName,
      Buffer.from(JSON.stringify({ event: "document.uploaded", documentId: id, storageKey })),
      { persistent: true, contentType: "application/json" },
    );
    await channel.waitForConfirms();

    response.status(202).json({ id, status: "queued" });
  } catch (error) {
    try {
      await pool.query(
        `UPDATE documents SET status = 'failed', updated_at = NOW() WHERE id = $1`,
        [id],
      );
    } catch (updateError) {
      console.error("No se pudo marcar el documento como fallido:", updateError);
    }
    next(error);
  }
});

const decisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  note: z.string().trim().max(1000).optional().default(""),
});

app.post("/api/documents/:id/decision", async (request, response, next) => {
  const parsed = decisionSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: "La decisión debe ser approved o rejected." });
    return;
  }

  try {
    const result = await pool.query(
      `UPDATE documents
       SET status = $2, decision_note = $3, updated_at = NOW()
       WHERE id = $1 AND status = 'needs_review'
       RETURNING id, filename, document_type, status, extracted_data, findings,
                 confidence, decision_note, created_at, updated_at`,
      [request.params.id, parsed.data.decision, parsed.data.note],
    );
    if (result.rowCount === 0) {
      const exists = await pool.query("SELECT id FROM documents WHERE id = $1", [request.params.id]);
      response.status(exists.rowCount ? 409 : 404).json({
        error: exists.rowCount
          ? "El documento no está pendiente de revisión."
          : "Documento no encontrado.",
      });
      return;
    }
    response.json(result.rows[0]);
  } catch (error) {
    next(error);
  }
});

app.post("/api/documents/:id/retry", async (request, response, next) => {
  let documentId: string | undefined;
  try {
    const result = await pool.query(
      `UPDATE documents
       SET status = 'queued', findings = '[]'::jsonb, confidence = NULL,
           extracted_data = NULL, field_evidence = '{}'::jsonb,
           agent_summary = NULL, agent_model = NULL, processing_error = NULL,
           updated_at = NOW()
       WHERE id = $1 AND status = 'failed'
       RETURNING id, storage_key`,
      [request.params.id],
    );
    if (result.rowCount === 0) {
      const exists = await pool.query("SELECT id FROM documents WHERE id = $1", [request.params.id]);
      response.status(exists.rowCount ? 409 : 404).json({
        error: exists.rowCount
          ? "Solo se pueden reintentar documentos con error."
          : "Documento no encontrado.",
      });
      return;
    }

    documentId = result.rows[0].id;
    channel.sendToQueue(
      queueName,
      Buffer.from(JSON.stringify({
        event: "document.uploaded",
        documentId,
        storageKey: result.rows[0].storage_key,
      })),
      { persistent: true, contentType: "application/json" },
    );
    await channel.waitForConfirms();
    response.status(202).json({ id: documentId, status: "queued" });
  } catch (error) {
    if (documentId) {
      try {
        await pool.query(
          `UPDATE documents
           SET status = 'failed',
               processing_error = 'No se pudo volver a programar el documento.',
               updated_at = NOW()
           WHERE id = $1 AND status = 'queued'`,
          [documentId],
        );
      } catch (updateError) {
        console.error("No se pudo restaurar el estado fallido del documento:", updateError);
      }
    }
    next(error);
  }
});

app.use((error: Error & { code?: string; type?: string }, _request: Request, response: Response, _next: NextFunction) => {
  if (error instanceof multer.MulterError) {
    response.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).json({ error: error.message });
    return;
  }
  if (error.type === "entity.parse.failed") {
    response.status(400).json({ error: "El cuerpo JSON de la solicitud no es válido." });
    return;
  }
  if (error.type === "entity.too.large") {
    response.status(413).json({ error: "El cuerpo de la solicitud es demasiado grande." });
    return;
  }
  if (error.message === "Solo se permiten documentos PDF o TXT.") {
    response.status(400).json({ error: error.message });
    return;
  }
  console.error(error);
  response.status(500).json({ error: "Error interno al procesar la solicitud." });
});

initialize()
  .then(() => app.listen(port, () => console.log(`API lista en el puerto ${port}`)))
  .catch((error) => {
    console.error("No se pudo inicializar la API:", error);
    process.exit(1);
  });

process.on("SIGTERM", async () => {
  await channel?.close();
  await brokerConnection?.close();
  await pool.end();
  process.exit(0);
});
