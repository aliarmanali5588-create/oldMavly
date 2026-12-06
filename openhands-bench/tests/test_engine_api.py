from __future__ import annotations

import importlib
import sys
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

config_module = importlib.import_module("app.config")
security_module = importlib.import_module("app.security")
service_module = importlib.import_module("app.service")
parse_config = config_module.parse_config
SlidingWindowRateLimiter = security_module.SlidingWindowRateLimiter
RunRegistry = service_module.RunRegistry
RunRecord = service_module.RunRecord


class SandboxEgressTests(unittest.TestCase):
    def test_sandbox_creation_disables_internet_access(self) -> None:
        captured: dict[str, object] = {}

        class FakeSandbox:
            sandbox_id = "sandbox-test"

            @staticmethod
            def create(template: str, **kwargs: object) -> "FakeSandbox":
                captured.update(kwargs)
                return FakeSandbox()

        fake_sdk = types.ModuleType("e2b")
        fake_sdk.Sandbox = FakeSandbox
        with patch.dict(sys.modules, {"e2b": fake_sdk}):
            from app.e2b_sandbox import E2BSandbox

            sandbox = E2BSandbox.create(
                api_key="test-key",
                template="test-template",
                lifetime_seconds=180,
                metadata={"purpose": "test"},
            )

        self.assertEqual(sandbox.sandbox_id, "sandbox-test")
        self.assertIs(captured.get("allow_internet_access"), False)


def completed_result() -> dict[str, object]:
    content = "<!doctype html><title>ok</title>"
    check = {"status": "passed", "detail": None, "durationMs": 1}
    return {
        "contractVersion": "2026-12-06.v1",
        "status": "completed",
        "files": [{"path": "index.html", "content": content, "bytes": len(content)}],
        "verification": {
            "install": check,
            "build": check,
            "runtime": check,
            "health": check,
        },
        "usage": {
            "providerRequests": 1,
            "promptTokens": None,
            "completionTokens": None,
            "costUsd": None,
            "costKnown": False,
        },
        "timing": {
            "totalMs": 10,
            "initMs": 1,
            "agentMs": 1,
            "installMs": 1,
            "buildMs": 1,
            "runtimeMs": 1,
            "healthMs": 1,
            "cleanupMs": 1,
        },
        "failure": None,
        "cleanupScheduled": True,
    }


TOKEN = "test-engine-token-" + ("x" * 32)
CONTRACT_HEADER = {"x-mavly-engine-contract": "2026-12-06.v1"}


def engine_request(**overrides: object) -> dict[str, object]:
    request: dict[str, object] = {
        "contractVersion": "2026-12-06.v1",
        "projectId": "mavly-project-1",
        "runId": "run_123",
        "prompt": "Build an accessible, responsive website with a clear information hierarchy. "
        * 8,
        "projectType": "website",
        "framework": "react-vite",
        "model": {
            "id": "deepseek/deepseek-v4.1-flash",
            "provider": "openrouter",
        },
        "limits": {
            "maxWallClockMs": 240_000,
            "maxProviderAttempts": 12,
            "maxFiles": 80,
            "maxFileBytes": 256 * 1024,
            "maxTotalBytes": 1_500_000,
        },
        "idempotencyKey": "run_123",
    }
    request.update(overrides)
    return request


class EngineApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.original_config = service_module.service.config
        self.original_registry = service_module.service.registry
        self.original_limiter = service_module.service.rate_limiter
        self.original_execute = service_module.service._execute
        self.config = parse_config(
            {
                "MAVLY_OPENHANDS_BENCH_TOKEN": TOKEN,
                "OPENROUTER_API_KEY": "test-openrouter-key",
                "E2B_API_KEY": "test-e2b-key",
                "MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE": "test-template",
            }
        )
        service_module.service.config = self.config
        service_module.service.registry = RunRegistry()
        service_module.service.rate_limiter = SlidingWindowRateLimiter(20)

        async def do_not_execute(_: object) -> None:
            return None

        service_module.service._execute = do_not_execute
        self.egress_patch = patch.object(
            service_module, "UNTRUSTED_EXECUTION_EGRESS_VERIFIED", True
        )
        self.egress_patch.start()
        self.client = TestClient(service_module.app)
        self.auth = {"authorization": f"Bearer {TOKEN}"}

    def tearDown(self) -> None:
        self.client.close()
        self.egress_patch.stop()
        service_module.service.config = self.original_config
        service_module.service.registry = self.original_registry
        service_module.service.rate_limiter = self.original_limiter
        service_module.service._execute = self.original_execute

    def submit(self, body: dict[str, object] | None = None):
        return self.client.post(
            "/v1/engine/runs",
            headers={**self.auth, **CONTRACT_HEADER},
            json=body or engine_request(),
        )

    def test_create_requires_bearer_and_contract_header_before_body_validation(self) -> None:
        response = self.client.post("/v1/engine/runs", json={"invalid": True})
        self.assertEqual(response.status_code, 401)

        invalid_auth = self.client.post(
            "/v1/engine/runs",
            headers={
                "authorization": "Bearer " + ("z" * 40),
                **CONTRACT_HEADER,
            },
            json={"invalid": True},
        )
        self.assertEqual(invalid_auth.status_code, 401)
        self.assertNotIn(TOKEN, invalid_auth.text)

        response = self.client.post(
            "/v1/engine/runs",
            headers={
                **self.auth,
                "x-mavly-engine-contract": "unsupported",
            },
            json={"invalid": True},
        )
        self.assertEqual(response.status_code, 412)

    def test_create_validates_contract_and_returns_run_handle(self) -> None:
        invalid = engine_request(
            model={"id": "unapproved/model", "provider": "openrouter"}
        )
        response = self.submit(invalid)
        self.assertEqual(response.status_code, 422)

        response = self.submit()
        self.assertEqual(response.status_code, 202)
        body = response.json()
        self.assertEqual(body["contractVersion"], "2026-12-06.v1")
        self.assertEqual(body["status"], "queued")
        self.assertIsInstance(body["runId"], str)

    def test_create_fails_closed_when_egress_policy_is_unverified(self) -> None:
        with patch.object(
            service_module, "UNTRUSTED_EXECUTION_EGRESS_VERIFIED", False
        ):
            response = self.submit()
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["code"], "EGRESS_POLICY_UNAVAILABLE")
        self.assertEqual(response.json()["data"], None)

    def test_get_returns_queued_status_for_owned_engine_run(self) -> None:
        created = self.submit().json()
        response = self.client.get(
            f"/v1/engine/runs/{created['runId']}",
            headers={**self.auth, **CONTRACT_HEADER},
        )
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["status"], "queued")
        self.assertEqual(body["runId"], created["runId"])
        self.assertIsNone(body["result"])
        self.assertIsNone(body["failure"])

    def test_bench_finished_maps_to_completed_only_with_full_evidence(self) -> None:
        async def complete(record: RunRecord) -> None:
            record.started_at = time.time()
            record.status = "finished"
            record.finished_at = time.time()
            record.cleanup_scheduled = True
            record.engine_result = completed_result()
            record.result = {"ok": True}

        service_module.service._execute = complete
        created = self.submit().json()
        response = self.client.get(
            f"/v1/engine/runs/{created['runId']}",
            headers={**self.auth, **CONTRACT_HEADER},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["status"], "completed")
        self.assertEqual(response.json()["result"]["status"], "completed")

    def test_idempotency_reuses_identical_submission_and_rejects_conflict(self) -> None:
        first = self.submit().json()
        repeated = self.submit().json()
        self.assertEqual(first["runId"], repeated["runId"])

        changed = engine_request(prompt="A different request. " * 20)
        conflict = self.submit(changed)
        self.assertEqual(conflict.status_code, 409)

    def test_cancel_and_status_report_cancelled(self) -> None:
        created = self.submit().json()
        url = f"/v1/engine/runs/{created['runId']}/cancel"
        cancelled = self.client.post(url, headers={**self.auth, **CONTRACT_HEADER}, json={})
        self.assertEqual(cancelled.status_code, 200)
        self.assertEqual(cancelled.json()["status"], "cancelled")
        repeated = self.client.post(url, headers={**self.auth, **CONTRACT_HEADER}, json={})
        self.assertEqual(repeated.status_code, 200)
        self.assertEqual(repeated.json()["status"], "cancelled")

        status = self.client.get(
            f"/v1/engine/runs/{created['runId']}",
            headers={**self.auth, **CONTRACT_HEADER},
        )
        self.assertEqual(status.json()["status"], "cancelled")
        self.assertEqual(status.json()["result"]["failure"]["class"], "cancelled")


if __name__ == "__main__":
    unittest.main()
