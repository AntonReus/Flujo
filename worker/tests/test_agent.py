import unittest
from unittest.mock import patch

import httpx
from pydantic import ValidationError

from agent import (
    AgentError,
    AgentResponse,
    ExtractedField,
    ExtractedFields,
    assess_response,
    extract_document,
)


def build_response(**overrides: dict[str, dict[str, str | float | None]]) -> AgentResponse:
    fields = {
        name: {"value": None, "confidence": 0.0, "evidence": None}
        for name in (
            "full_name",
            "email",
            "phone",
            "invoice_number",
            "amount",
            "currency",
            "expiration_date",
            "parties",
        )
    }
    fields.update(overrides)
    return AgentResponse.model_validate({
        "fields": fields,
        "summary": "Factura de prueba.",
        "confidence": 0.92,
    })


class AgentAssessmentTests(unittest.TestCase):
    def test_accepts_structured_values_with_verifiable_evidence(self) -> None:
        result = build_response(
            invoice_number={
                "value": "INV-2026-001",
                "confidence": 0.94,
                "evidence": "Invoice Number: INV-2026-001",
            },
            amount={
                "value": "1000.00",
                "confidence": 0.91,
                "evidence": "Total due: USD 1,000.00",
            },
        )

        assessment = assess_response(
            result,
            "invoice",
            "Invoice Number: INV-2026-001\nTotal due: USD 1,000.00",
            confidence_threshold=0.7,
            was_truncated=False,
        )

        self.assertEqual(assessment.fields["invoice_number"], "INV-2026-001")
        self.assertEqual(assessment.fields["amount"], "1000.00")
        self.assertTrue(assessment.evidence["amount"]["verified"])
        self.assertEqual(assessment.confidence, 0.91)
        self.assertEqual(assessment.findings, [])

    def test_normalizes_amount_with_currency_for_deterministic_rules(self) -> None:
        result = build_response(amount={
            "value": "USD 1,299.90",
            "confidence": 0.95,
            "evidence": "Total due: USD 1,299.90",
        })

        assessment = assess_response(
            result,
            "invoice",
            "Total due: USD 1,299.90",
            confidence_threshold=0.7,
            was_truncated=False,
        )

        self.assertEqual(assessment.fields["amount"], "1299.90")
        self.assertEqual(assessment.evidence["amount"]["value"], "1299.90")
        self.assertEqual(assessment.evidence["amount"]["quote"], "Total due: USD 1,299.90")
        self.assertTrue(assessment.evidence["amount"]["verified"])

    def test_drops_a_value_when_its_quote_is_not_from_the_document(self) -> None:
        result = build_response(invoice_number={
            "value": "INV-2026-001",
            "confidence": 0.95,
            "evidence": "Invoice Number: INV-2026-001",
        })

        assessment = assess_response(
            result,
            "invoice",
            "Invoice Number: INV-2026-999",
            confidence_threshold=0.7,
            was_truncated=False,
        )

        self.assertNotIn("invoice_number", assessment.fields)
        self.assertFalse(assessment.evidence["invoice_number"]["verified"])
        self.assertTrue(any("evidencia" in finding for finding in assessment.findings))
        self.assertEqual(assessment.confidence, 0.0)

    def test_routes_low_confidence_and_truncated_documents_to_review(self) -> None:
        result = build_response(email={
            "value": "ana@example.com",
            "confidence": 0.55,
            "evidence": "ana@example.com",
        })

        low_confidence = assess_response(
            result,
            "cv",
            "Contact: ana@example.com",
            confidence_threshold=0.7,
            was_truncated=False,
        )
        truncated = assess_response(
            result,
            "cv",
            "Contact: ana@example.com",
            confidence_threshold=0.7,
            was_truncated=True,
        )

        self.assertLess(low_confidence.confidence, 0.7)
        self.assertTrue(any("Confianza baja" in finding for finding in low_confidence.findings))
        self.assertLess(truncated.confidence, 0.7)
        self.assertTrue(any("límite de análisis" in finding for finding in truncated.findings))

    def test_schema_requires_every_known_field(self) -> None:
        schema = AgentResponse.model_json_schema()
        self.assertIn("fields", schema["required"])
        self.assertEqual(
            set(ExtractedFields.model_fields),
            {
                "full_name", "email", "phone", "invoice_number",
                "amount", "currency", "expiration_date", "parties",
            },
        )
        with self.assertRaises(ValidationError):
            ExtractedField.model_validate({
                "value": "invented",
                "confidence": 1.2,
                "evidence": "text",
            })


class AgentRetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_retries_transient_server_errors_and_returns_structured_data(self) -> None:
        model_response = build_response(invoice_number={
            "value": "INV-1",
            "confidence": 0.9,
            "evidence": "Invoice Number: INV-1",
        })
        calls = 0

        def handler(_request: httpx.Request) -> httpx.Response:
            nonlocal calls
            calls += 1
            if calls == 1:
                return httpx.Response(503)
            return httpx.Response(200, json={
                "message": {"content": model_response.model_dump_json()}
            })

        async def no_wait(_seconds: float) -> None:
            return None

        with patch("agent.asyncio.sleep", new=no_wait):
            assessment = await extract_document(
                "Invoice Number: INV-1",
                "invoice",
                confidence_threshold=0.7,
                transport=httpx.MockTransport(handler),
            )

        self.assertEqual(calls, 2)
        self.assertEqual(assessment.fields["invoice_number"], "INV-1")

    async def test_stops_after_bounded_transient_retries(self) -> None:
        calls = 0

        def handler(_request: httpx.Request) -> httpx.Response:
            nonlocal calls
            calls += 1
            return httpx.Response(503)

        async def no_wait(_seconds: float) -> None:
            return None

        with patch("agent.asyncio.sleep", new=no_wait):
            with self.assertRaisesRegex(AgentError, "HTTP 503"):
                await extract_document(
                    "Invoice Number: INV-1",
                    "invoice",
                    confidence_threshold=0.7,
                    transport=httpx.MockTransport(handler),
                )

        self.assertEqual(calls, 3)


if __name__ == "__main__":
    unittest.main()
