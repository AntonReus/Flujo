import asyncio
import io
import json
import os
import sys
from collections.abc import Mapping
from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any

import aio_pika
import boto3
import psycopg
from psycopg.types.json import Jsonb
from pypdf import PdfReader

from agent import AgentError, extract_document

QUEUE_NAME = "document.processing"
DATABASE_URL = os.environ["DATABASE_URL"]
BUCKET = os.getenv("S3_BUCKET", "workflow-documents")

s3 = boto3.client(
    "s3",
    endpoint_url=os.getenv("S3_ENDPOINT"),
    aws_access_key_id=os.getenv("S3_ACCESS_KEY", "workflow-access-key"),
    aws_secret_access_key=os.getenv("S3_SECRET_KEY", "workflow-secret-key"),
    region_name="us-east-1",
)


def extract_text(content: bytes, filename: str) -> str:
    if filename.lower().endswith(".pdf"):
        reader = PdfReader(io.BytesIO(content))
        return "\n".join(page.extract_text() or "" for page in reader.pages).strip()
    return content.decode("utf-8-sig", errors="replace").strip()


def evaluate(
    document_type: str,
    text: str,
    fields: Mapping[str, Any],
    rules: dict[str, Any],
    agent_confidence: float,
) -> tuple[list[str], float]:
    findings = []
    if len(text.strip()) < rules["min_text_chars"]:
        findings.append("El texto extraído es demasiado breve; se requiere revisión manual.")

    if document_type == "cv" and rules["require_email"] and not fields.get("email"):
        findings.append("No se detectó un correo electrónico de contacto.")
    elif document_type == "invoice":
        if rules["require_invoice_number"] and not fields.get("invoice_number"):
            findings.append("No se detectó un número de factura.")
        if rules["require_amount"] and not fields.get("amount"):
            findings.append("No se detectó el importe total.")
        if fields.get("amount"):
            try:
                amount = Decimal(str(fields["amount"]).replace(",", ""))
                if amount > Decimal(str(rules["auto_approve_limit"])):
                    findings.append(
                        f"El importe supera el umbral de aprobación automática "
                        f"({rules['auto_approve_limit']:,.2f})."
                    )
            except InvalidOperation:
                findings.append("No fue posible interpretar el importe; se requiere revisión manual.")
    elif document_type == "contract":
        expiration = fields.get("expiration_date")
        if rules["require_expiration_date"] and not expiration:
            findings.append("No se detectó una fecha de vencimiento o vigencia.")
        if expiration and rules["require_future_expiration"]:
            try:
                if date.fromisoformat(str(expiration)) < date.today():
                    findings.append("La fecha de vencimiento del contrato ya pasó.")
            except ValueError:
                findings.append("La fecha de vencimiento detectada no es válida.")

    return findings, round(agent_confidence, 2)


def update_document(
    document_id: str,
    status: str,
    fields: Mapping[str, Any],
    findings: list[str],
    confidence: float,
    field_evidence: Mapping[str, Mapping[str, Any]],
    agent_summary: str | None,
    agent_model: str | None,
    processing_error: str | None,
) -> None:
    with psycopg.connect(DATABASE_URL) as connection:
        connection.execute(
            """UPDATE documents
               SET status = %s, extracted_data = %s, findings = %s,
                   confidence = %s, field_evidence = %s, agent_summary = %s,
                   agent_model = %s, processing_error = %s, updated_at = NOW()
               WHERE id = %s""",
            (
                status,
                Jsonb(dict(fields)),
                Jsonb(findings),
                confidence,
                Jsonb({key: dict(value) for key, value in field_evidence.items()}),
                agent_summary,
                agent_model,
                processing_error,
                document_id,
            ),
        )


async def process_message(message: aio_pika.abc.AbstractIncomingMessage) -> None:
    async with message.process(requeue=False):
        document_id: str | None = None
        try:
            event = json.loads(message.body)
            raw_document_id = event.get("documentId") if isinstance(event, dict) else None
            if not isinstance(raw_document_id, str) or not raw_document_id:
                raise ValueError("El evento no contiene un documentId válido.")
            document_id = raw_document_id
            storage_key = event["storageKey"]
            with psycopg.connect(DATABASE_URL) as connection:
                row = connection.execute(
                    """SELECT documents.document_type, documents.filename,
                              workflow_rules.configuration
                       FROM documents
                       JOIN workflow_rules ON workflow_rules.document_type = documents.document_type
                       WHERE documents.id = %s""",
                    (document_id,),
                ).fetchone()
                if not row:
                    raise ValueError(f"No existe el documento {document_id}.")
                document_type, filename, rules = row
                connection.execute(
                    """UPDATE documents
                       SET status = 'processing', processing_error = NULL,
                           processing_attempts = processing_attempts + 1,
                           updated_at = NOW()
                       WHERE id = %s""",
                    (document_id,),
                )

            response = s3.get_object(Bucket=BUCKET, Key=storage_key)
            text = extract_text(response["Body"].read(), filename)
            assessment = await extract_document(
                text,
                document_type,
                confidence_threshold=rules["confidence_threshold"],
            )
            findings, confidence = evaluate(
                document_type,
                text,
                assessment.fields,
                rules,
                assessment.confidence,
            )
            findings.extend(assessment.findings)
            status = "needs_review" if findings or confidence < rules["confidence_threshold"] else "approved"
            update_document(
                document_id,
                status,
                assessment.fields,
                findings,
                confidence,
                assessment.evidence,
                assessment.summary,
                assessment.model,
                None,
            )
            print(f"Documento {document_id}: {status} ({confidence})")
        except Exception as error:
            print(f"Error procesando documento {document_id}: {error}", file=sys.stderr)
            if document_id is None:
                return

            user_message = str(error) if isinstance(error, AgentError) else (
                "Error interno al procesar el documento. Puedes reintentarlo."
            )
            try:
                update_document(
                    document_id,
                    "failed",
                    {},
                    [user_message],
                    0,
                    {},
                    None,
                    None,
                    user_message,
                )
            except Exception as update_error:
                print(
                    f"No se pudo guardar el fallo de {document_id}: {update_error}",
                    file=sys.stderr,
                )


async def main() -> None:
    connection = await aio_pika.connect_robust(os.environ["AMQP_URL"])
    channel = await connection.channel()
    await channel.set_qos(prefetch_count=1)
    queue = await channel.declare_queue(QUEUE_NAME, durable=True)
    print(f"Worker escuchando {QUEUE_NAME}; modelo local {os.getenv('OLLAMA_MODEL', 'qwen2.5:1.5b')}")
    await queue.consume(process_message)
    await asyncio.Future()


if __name__ == "__main__":
    asyncio.run(main())
