import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PlanTaskReviewAttempt } from "../extensions/plan-task-review.ts";

const owner = { sessionId: "test-session", cwd: "/project" };
const task = {
	id: "task-a", title: "Existing work", status: "in_progress", priority: "medium", notes: "Progress",
	dependencies: [], created: "2026-01-01T00:00:00.000Z", updated: "2026-01-01T00:00:00.000Z",
};
const list = { action: "list", scope: "all" };
function call(id: string, args: unknown) { return { type: "toolCall", id, name: "telos_tasks", arguments: args }; }
function result(id: string, details: unknown) { return { role: "toolResult", toolCallId: id, toolName: "telos_tasks", details, isError: false }; }
function finish(attempt: PlanTaskReviewAttempt, calls: unknown[], results: unknown[]) {
	attempt.finishTurn({ message: { role: "assistant", stopReason: "toolUse", content: calls }, toolResults: results } as never);
}
function acknowledge(attempt: PlanTaskReviewAttempt, outcome: "already-covered" | "updated") {
	attempt.finishTurn({ message: { role: "assistant", stopReason: "stop", content: [
		{ type: "text", text: `Reviewed the checklist.\nPLAN_TASK_REVIEW ${attempt.challenge} ${outcome}` },
	] }, toolResults: [] } as never);
}
function admit(attempt: PlanTaskReviewAttempt, id: string, input: unknown) {
	assert.equal(attempt.admit(id, "telos_tasks", input, () => true, () => true), undefined);
}

function attemptWithList() {
	const attempt = new PlanTaskReviewAttempt(owner);
	admit(attempt, "list", list);
	finish(attempt, [call("list", list)], [result("list", { rejected: false, tasks: [task] })]);
	assert.equal(attempt.failure, false);
	return attempt;
}

describe("Plan task review finalized operations", () => {
	it("accepts a full-list when Pi removes an optional null field from the admitted arguments", () => {
		const attempt = new PlanTaskReviewAttempt(owner);
		admit(attempt, "list", list);
		finish(attempt, [call("list", { ...list, id: null })], [result("list", { rejected: false, tasks: [task] })]);
		acknowledge(attempt, "already-covered");
		assert.equal(attempt.completion, "already-covered");
	});

	it("accepts a guarded mutation matching the validated operation rather than raw assistant arguments", () => {
		const attempt = attemptWithList();
		const operation = { action: "update", id: task.id, notes: "42" };
		admit(attempt, "update", operation);
		const permit = attempt.captureAuthorization()({ ...owner, toolCallId: "update", operation });
		assert.ok(permit?.isCurrent());
		finish(attempt, [call("update", { ...operation, notes: 42 })], [result("update", {
			rejected: false, task: { ...task, notes: operation.notes, updated: "2026-01-01T00:00:01.000Z" },
		})]);
		assert.equal(permit.isCurrent(), false);
		acknowledge(attempt, "updated");
		assert.equal(attempt.completion, "updated");
	});

	it("requires one matching finalized call and successful structured result", () => {
		const admittedCall = call("list", list);
		const admittedResult = result("list", { rejected: false, tasks: [task] });
		for (const [calls, results] of [
			[[call("other", list)], [admittedResult]],
			[[{ ...admittedCall, name: "other" }], [admittedResult]],
			[[admittedCall, admittedCall], [admittedResult]],
			[[admittedCall], [admittedResult, admittedResult]],
			[[admittedCall], [{ ...admittedResult, toolCallId: "other" }]],
			[[admittedCall], [{ ...admittedResult, toolName: "other" }]],
			[[admittedCall], [{ ...admittedResult, isError: true }]],
			[[admittedCall], [result("list", { rejected: true, tasks: [task] })]],
			[[admittedCall], [result("list", { rejected: false })]],
		]) {
			const attempt = new PlanTaskReviewAttempt(owner);
			admit(attempt, "list", list);
			finish(attempt, calls, results);
			acknowledge(attempt, "already-covered");
			assert.equal(attempt.completion, undefined, JSON.stringify({ calls, results }));
			assert.equal(attempt.failure, true);
		}
	});

	it("requires a claimed permit and matching mutation details", () => {
		const operation = { action: "update", id: task.id, notes: "More progress" };
		for (const claim of [false, true]) {
			const attempt = attemptWithList();
			admit(attempt, "update", operation);
			if (claim) assert.ok(attempt.captureAuthorization()({ ...owner, toolCallId: "update", operation })?.isCurrent());
			finish(attempt, [call("update", operation)], [result("update", { rejected: false,
				task: { ...task, notes: claim ? "Unrelated modification" : operation.notes },
			})]);
			acknowledge(attempt, "updated");
			assert.equal(attempt.completion, undefined);
			assert.equal(attempt.failure, true);
		}
	});
});
