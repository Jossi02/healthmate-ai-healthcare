"""Background WAS write helpers executed after the response is returned."""
from __future__ import annotations

import json
import logging
import hashlib
import time
import uuid
from typing import Any, TypedDict

from app.core.exceptions import ExternalServiceError
from app.core.intents import INTENT_APPROVAL, INTENT_RECORD
from app.graph.deps import NodeDeps
from app.schemas.llm_responses import PlanExtractResponse, PlanModifyResponse
from app.schemas.state import PendingWrite
from app.schemas.was import to_plan_create_batches, to_plan_update_batches

logger = logging.getLogger(__name__)

_PLAN_EXTRACT_PROMPT = """\
Extract a structured workout or diet plan from the AI response below.
If there is no concrete plan, return has_plan as false.

Return JSON in this format:
{
  "has_plan": true/false,
  "plan_type": "workout" | "diet",
  "items": [
    {
      "name": "Plan item name",
      "detail": "Short description",
      "day": "YYYY-MM-DD date",
      "ex_list": [{"exercise_name": "Exercise name", "sets": 3}]
    }
  ]
}
"""

_PLAN_MODIFY_PROMPT = """\
Compare the original plan with the AI revision response below and return the fully updated plan as JSON.
Do not return only changed fields. Return the complete final plan.
If there are no meaningful changes, return has_changes as false.

Return JSON in this format:
{
  "has_changes": true/false,
  "plan_type": "workout" | "diet",
  "items": [
    {
      "name": "Plan item name",
      "detail": "Short description",
      "day": "YYYY-MM-DD date",
      "ex_list": [{"exercise_name": "Exercise name", "sets": 3}]
    }
  ]
}
"""


class WriteExecutionResult(TypedDict):
    pending: list[PendingWrite]
    write_succeeded: bool
    applied_profile_changes: dict[str, Any] | None
    failed_write_types: list[str]
    plan_rejected: bool
    succeeded_write_ids: list[str]


async def execute_was_writes(
    deps: NodeDeps,
    user_id: str,
    intent: str,
    response: str,
    record_type: str | None,
    profile_changes: dict[str, Any] | None,
    today_plan: list[dict] | None,
    search_results: list[dict] | None,
    modify_target: str | None,
    modify_plan_context: dict | None,
    proposed_plan: list[dict] | None,
    proposed_plan_type: str | None,
    proposed_plan_action: str | None,
    command_id: str | None = None,
    command_us: int | None = None,
) -> WriteExecutionResult:
    """Execute WAS writes and return pending retries plus approval success state."""

    del response, today_plan, search_results, modify_plan_context
    command_id = command_id or uuid.uuid4().hex
    command_us = command_us or time.time_ns() // 1000

    pending: list[PendingWrite] = []
    write_succeeded = False
    applied_profile_changes: dict[str, Any] | None = None
    failed_write_types: list[str] = []
    succeeded_write_ids: list[str] = []
    mixed_delete_attempted = False
    mixed_delete_succeeded = False

    if intent == INTENT_RECORD and profile_changes:
        if record_type == "plan_check":
            item_id = profile_changes.get("item_id")
            if item_id:
                write = _make_pending_write(user_id, command_id, "plan_check", profile_changes)
                try:
                    await deps.was.put_plan_check(
                        user_id,
                        item_id,
                        idempotency_key=write["idempotency_key"],
                        receipt_id=write["write_id"],
                    )
                    logger.info("plan_check WAS write succeeded: %s", item_id)
                    write_succeeded = True
                    succeeded_write_ids.append(write["write_id"])
                except ExternalServiceError as exc:
                    logger.warning("plan_check WAS write failed: %s", exc)
                    pending.append(write)
                    failed_write_types.append("plan_check")
        elif record_type == "plan_delete":
            delete_succeeded = await _execute_plan_delete_write(
                deps=deps,
                user_id=user_id,
                command_id=command_id,
                command_us=command_us,
                payload=profile_changes,
                pending=pending,
                failed_write_types=failed_write_types,
                succeeded_write_ids=succeeded_write_ids,
            )
            write_succeeded = delete_succeeded
        elif record_type == "profile":
            write = _make_pending_write(user_id, command_id, "profile", profile_changes)
            try:
                await deps.was.put_user_profile(user_id, write["payload"])
                logger.info("profile WAS write succeeded")
                write_succeeded = True
                succeeded_write_ids.append(write["write_id"])
                applied_profile_changes = dict(profile_changes)
            except ExternalServiceError as exc:
                logger.warning("profile WAS write failed: %s", exc)
                pending.append(write)
                failed_write_types.append("profile")

    if intent == INTENT_APPROVAL and record_type == "plan_delete" and profile_changes:
        mixed_delete_attempted = True
        mixed_delete_succeeded = await _execute_plan_delete_write(
            deps=deps,
            user_id=user_id,
            command_id=command_id,
            command_us=command_us,
            payload=profile_changes,
            pending=pending,
            failed_write_types=failed_write_types,
            succeeded_write_ids=succeeded_write_ids,
        )

    if intent == INTENT_APPROVAL and proposed_plan:
        resolved_plan_type = proposed_plan_type or modify_target or "workout"
        write_type = "plan_update" if proposed_plan_action == "update" else "plan_create"
        raw_payload = {
            "plan_type": resolved_plan_type,
            "items": proposed_plan,
        }

        try:
            if write_type == "plan_update":
                plan_payloads = to_plan_update_batches(
                    {
                        "has_changes": True,
                        **raw_payload,
                    }
                )
            else:
                plan_payloads = to_plan_create_batches(
                    {
                        "has_plan": True,
                        **raw_payload,
                    }
                )
        except Exception as exc:
            logger.exception("approval WAS payload generation failed: %s", exc)
            return {
                "pending": pending,
                "write_succeeded": False,
                "applied_profile_changes": applied_profile_changes,
                "failed_write_types": failed_write_types,
                "plan_rejected": len(failed_write_types) > len(pending),
                "succeeded_write_ids": succeeded_write_ids,
            }

        if not plan_payloads:
            logger.warning("approval WAS write skipped: plan payload generation returned empty")
            return {
                "pending": pending,
                "write_succeeded": False,
                "applied_profile_changes": applied_profile_changes,
                "failed_write_types": failed_write_types,
                "plan_rejected": len(failed_write_types) > len(pending),
                "succeeded_write_ids": succeeded_write_ids,
            }

        successful_writes = 0
        for plan_payload in plan_payloads:
            if write_type == "plan_create":
                # Carry the approval through outbox retries. A generic 409 never authorizes a PUT.
                plan_payload = {**plan_payload, "on_conflict": "replace"}
            write = _make_pending_write(user_id, command_id, write_type, plan_payload, command_us)
            plan_payload = write["payload"]
            try:
                if write_type == "plan_update":
                    await deps.was.put_plan_update(user_id, plan_payload)
                else:
                    await deps.was.post_plan_create(user_id, plan_payload)
                logger.info(
                    "approval WAS write succeeded (%s:%s)",
                    write_type,
                    plan_payload.get("plan_type"),
                )
                successful_writes += 1
                succeeded_write_ids.append(write["write_id"])
            except ExternalServiceError as exc:
                logger.warning(
                    "approval WAS write failed (%s:%s): %s",
                    write_type,
                    plan_payload.get("plan_type"),
                    exc,
                )
                # A conflicting submission or a superseded version is final.
                if not exc.is_http_status(409, 412):
                    pending.append(write)
                failed_write_types.append(write_type)

        plan_write_succeeded = successful_writes == len(plan_payloads) and successful_writes > 0
        write_succeeded = plan_write_succeeded and (not mixed_delete_attempted or mixed_delete_succeeded)

    return {
        "pending": pending,
        "write_succeeded": write_succeeded,
        "applied_profile_changes": applied_profile_changes,
        # Only permanent plan conflicts are omitted from pending. Count before
        # deduplicating because a bundle may contain two creates.
        "plan_rejected": len(failed_write_types) > len(pending),
        "failed_write_types": sorted(set(failed_write_types)),
        "succeeded_write_ids": succeeded_write_ids,
    }


async def _execute_plan_delete_write(
    *,
    deps: NodeDeps,
    user_id: str,
    command_id: str,
    command_us: int,
    payload: dict[str, Any],
    pending: list[PendingWrite],
    failed_write_types: list[str],
    succeeded_write_ids: list[str],
) -> bool:
    plan_type = payload.get("plan_type")
    target_scope = payload.get("target_scope")
    target_dates = payload.get("target_dates") or []
    if not plan_type or (target_scope != "all" and not target_dates):
        return False

    write = _make_pending_write(user_id, command_id, "plan_delete", payload, command_us)
    try:
        await deps.was.delete_plan(user_id, write["payload"])
        logger.info("plan_delete WAS write succeeded: %s %s %s", plan_type, target_scope, target_dates)
        succeeded_write_ids.append(write["write_id"])
        return True
    except ExternalServiceError as exc:
        logger.warning("plan_delete WAS write failed: %s", exc)
        if not exc.is_http_status(409, 412):
            pending.append(write)
        failed_write_types.append("plan_delete")
        return False


def _make_pending_write(
    user_id: str, command_id: str, write_type: str, payload: dict[str, Any], command_us: int | None = None
) -> PendingWrite:
    # One batch per plan type. The server checks payload equality on replay.
    scope = json.dumps([user_id, command_id, write_type, payload.get("plan_type")])
    key = hashlib.sha256(scope.encode("utf-8")).hexdigest()[:32]
    clean_payload = {**payload, "_idempotency_key": key}
    clean_payload.pop("idempotency_key", None)
    write_id = key
    if write_type.startswith("plan_"):
        # Distinct payloads of one submission must never share a completion receipt.
        content = json.dumps(clean_payload, sort_keys=True, separators=(",", ":"))
        write_id = hashlib.sha256(content.encode("utf-8")).hexdigest()[:32]
        clean_payload["_receipt_id"] = write_id
        if write_type != "plan_check":
            clean_payload["_command_us"] = command_us or time.time_ns() // 1000
    return {
        "write_type": write_type,
        "payload": clean_payload,
        "write_id": write_id,
        "idempotency_key": key,
    }


async def _extract_plan_from_response(deps: NodeDeps, response: str) -> dict | None:
    """Extract a structured plan from a free-form AI response."""

    try:
        raw = await deps.router.generate(
            system_prompt=_PLAN_EXTRACT_PROMPT,
            user_content=f"AI response:\n{response}",
            response_schema=PlanExtractResponse,
        )
        result = PlanExtractResponse.model_validate_json(raw)
        if result.has_plan and result.items:
            return result.model_dump()
        return None
    except Exception as exc:
        logger.warning("Plan extraction failed: %s", exc)
        return None


async def _extract_modified_plan(
    deps: NodeDeps, original_plan: dict, response: str
) -> dict | None:
    """Extract a fully modified plan from the original plan plus AI response."""

    original_json = json.dumps(original_plan, ensure_ascii=False)[:1000]
    try:
        raw = await deps.router.generate(
            system_prompt=_PLAN_MODIFY_PROMPT,
            user_content=f"Original plan:\n{original_json}\n\nAI revision response:\n{response}",
            response_schema=PlanModifyResponse,
        )
        result = PlanModifyResponse.model_validate_json(raw)
        if result.has_changes and result.items:
            return result.model_dump()
        return None
    except Exception as exc:
        logger.warning("Modified plan extraction failed: %s", exc)
        return None
