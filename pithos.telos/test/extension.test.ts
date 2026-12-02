import assert from "node:assert/strict";
import { createEventBus, withFileMutationQueue, type EventBus } from "@earendil-works/pi-coding-agent";
import { mkdtemp, realpath, readdir, readFile, writeFile, unlink, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { rm } from "node:fs/promises";
import telos from "../src/telos";
import { captureTaskSession, loadSessionTasks, runSessionOperation } from "../src/session-store";
import type { Task, TaskOperation } from "../src/tasks";

const directories: string[] = [];
after(async () => { for (const directory of directories) await rm(directory, { recursive: true, force: true }); });
async function directory() {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), "telos-extension-")));
	directories.push(cwd);
	return cwd;
}
function harness(bus?: EventBus) {
	let command: any;
	let tool: any;
	const events = new Map<string, (...args: any[]) => any>();
	telos({
		events: bus,
		registerCommand: (_name: string, value: any) => { command = value; },
		registerTool: (value: any) => { tool = value; },
		on: (event: string, handler: any) => { events.set(event, handler); },
	} as any);
	return { command, tool, events };
}
function context(cwd: string, id: string, sessionFile?: string) {
	return {
		cwd, hasUI: false, mode: "json",
		sessionManager: { getSessionId: () => id, getSessionFile: () => sessionFile },
		ui: { notify: () => {} },
	};
}

function withFooter(ctx: ReturnType<typeof context>, fg = (_color: string, text: string) => text) {
	const statuses = new Map<string, string>();
	return { ...ctx, hasUI: true, mode: "tui", statuses, ui: {
		...ctx.ui,
		theme: { fg },
		setStatus(key: string, text?: string) {
			if (text === undefined) statuses.delete(key);
			else statuses.set(key, text);
		},
	} };
}

const PLAN_REVIEW_CHANNEL = "pithos.telos.plan-review";
type GuardDiscovery = { version: number; kind: string; reply(provider: unknown): void };
function onGuardRequest(bus: EventBus, respond: (request: GuardDiscovery) => void) {
	return bus.on(PLAN_REVIEW_CHANNEL, (data) => {
		const request = data as GuardDiscovery | undefined;
		if (request?.kind === "guard") respond(request);
	});
}

describe("optional Plan review integration", () => {
	it("advertises one version-1 capability synchronously and releases it on shutdown", async () => {
		const bus = createEventBus();
		const { events } = harness(bus);
		const replies: unknown[] = [];
		const reply = (provider: unknown) => replies.push(provider);
		for (const request of [null, {}, { version: 1, reply }, { version: 2, kind: "capability", reply },
			{ version: "1", kind: "capability", reply }, { version: 1, kind: "capability", reply: null },
			{ version: 1, kind: "guard", reply }]) {
			bus.emit(PLAN_REVIEW_CHANNEL, request);
		}
		assert.deepEqual(replies, []);
		bus.emit(PLAN_REVIEW_CHANNEL, { version: 1, kind: "capability", reply });
		assert.deepEqual(replies, [{ version: 1 }]);

		await events.get("session_shutdown")!({ reason: "reload" }, context(await directory(), "capability"));
		harness(bus);
		bus.emit(PLAN_REVIEW_CHANNEL, { version: 1, kind: "capability", reply });
		assert.deepEqual(replies, [{ version: 1 }, { version: 1 }], "reload must not leave duplicate capabilities");
	});

	it("authorizes the normalized tool call for the captured owner before queueing and honors denial", async () => {
		const cwd = await directory();
		const alias = join(cwd, "alias");
		await symlink(cwd, alias, "junction");
		const ctx = context(alias, "physical-session-id");
		const bus = createEventBus();
		const { tool } = harness(bus);
		const foundation = (await tool.execute("initial", { action: "create", title: "Foundation" }, undefined, undefined, ctx)).details.task;
		const listed = await tool.execute("list", { action: "list", scope: "all" }, undefined, undefined, ctx);
		let permit: unknown = { version: 1, expectedTasks: listed.details.tasks, isCurrent: () => true };
		const requests: unknown[] = [];
		const discoveries: GuardDiscovery[] = [];
		onGuardRequest(bus, (request) => {
			discoveries.push(request);
			request.reply({ version: 1, authorize: (call: unknown) => { requests.push(call); return permit; } });
		});

		const params = { action: "create", title: "Review work", priority: "high", notes: "Task notes", dependencies: [foundation.id], scope: "all" };
		const pending = tool.execute("review-create", params, undefined, undefined, ctx);
		// The queued write must not depend on a mutable reference to the caller's params.
		params.dependencies.length = 0;
		const result = await pending;
		assert.deepEqual(discoveries.map((request) => Object.keys(request).sort()), [["kind", "reply", "version"]]);
		assert.equal(discoveries[0].version, 1);
		assert.deepEqual(requests, [{
			toolCallId: "review-create", sessionId: "physical-session-id", cwd,
			operation: { action: "create", title: "Review work", priority: "high", notes: "Task notes", dependencies: [foundation.id] },
		}]);
		assert.equal(result.details.rejected, false);
		assert.equal(result.details.task.status, "todo");
		assert.deepEqual(result.details.task.dependencies, [foundation.id]);

		permit = undefined;
		await assert.rejects(() => tool.execute("denied", { action: "create", title: "Not authorized" }, undefined, undefined, ctx), /Plan review/i);
		assert.equal((await tool.execute("list", { action: "list", scope: "all" }, undefined, undefined, ctx)).details.tasks.length, 2);
	});

	it("fails closed for malformed or ambiguous replies, without treating late replies or absence as a guard", async () => {
		const ctx = { ...context(await directory(), "guard-validation"), hasUI: true };
		const bus = createEventBus();
		const { command, tool } = harness(bus);
		type Reply = GuardDiscovery["reply"];
		let respond: (reply: Reply) => void = () => {};
		let discoveries = 0;
		onGuardRequest(bus, ({ reply }) => { discoveries++; respond(reply); });
		const execute = (params: Record<string, unknown>) => tool.execute("call", params, undefined, undefined, ctx);
		const created = (await execute({ action: "create", title: "Manual work", status: "done" })).details.task;
		assert.equal(created.status, "done", "no reply means ordinary tool semantics");
		let lateAuthorizations = 0;
		respond = (reply) => queueMicrotask(() => {
			reply({ version: 1, authorize() { lateAuthorizations++; } });
			reply(Promise.reject(new Error("Late guard reply rejected")));
		});
		assert.equal((await execute({ action: "reopen", id: created.id })).details.task.status, "todo");
		assert.equal(lateAuthorizations, 0);
		// Give node:test an event-loop turn to detect any unhandled rejection from the late reply.
		await new Promise<void>((resolve) => setImmediate(resolve));

		const expectedTasks = (await execute({ action: "list", scope: "all" })).details.tasks;
		const validPermit = { version: 1, expectedTasks, isCurrent: () => true };
		const validGuard = { version: 1, authorize: () => validPermit };
		const marker = "PRIVATE_REVIEW_CONTENT";
		const throws = () => { throw new Error(marker); };
		const invalid: Array<[string, (reply: Reply) => void]> = [
			["explicit undefined reply", (reply) => reply(undefined)],
			["null provider", (reply) => reply(null)],
			["wrong provider version", (reply) => reply({ ...validGuard, version: 2 })],
			["missing authorize", (reply) => reply({ version: 1 })],
			["duplicate replies", (reply) => { reply(validGuard); reply(validGuard); }],
			["throwing authorize", (reply) => reply({ version: 1, authorize: throws })],
			["throwing provider field", (reply) => reply({ get version() { return throws(); } })],
			...([
				["wrong permit version", { ...validPermit, version: 2 }],
				["missing current check", { version: 1, expectedTasks }],
				["non-array snapshot", { ...validPermit, expectedTasks: {} }],
				["malformed task", { ...validPermit, expectedTasks: [{ ...expectedTasks[0], status: marker }] }],
				["duplicate task ID", { ...validPermit, expectedTasks: [expectedTasks[0], expectedTasks[0]] }],
				["malformed dependencies", { ...validPermit, expectedTasks: [{ ...expectedTasks[0], dependencies: ["missing-id"] }] }],
			] as const).map(([label, permit]): [string, (reply: Reply) => void] => [label, (reply) => reply({ version: 1, authorize: () => permit })]),
			["asynchronous authorize", (reply) => reply({ version: 1, authorize: async () => validPermit })],
			["asynchronous error", (reply) => reply({ version: 1, authorize: async () => throws() })],
		];
		const safeFailure = (error: unknown) => {
			assert.match(String(error), /Plan review/i);
			assert.doesNotMatch(String(error), new RegExp(marker));
			return true;
		};
		for (const [label, invalidResponse] of invalid) {
			respond = invalidResponse;
			await assert.rejects(() => execute({ action: "create", title: "Must not add" }), safeFailure, label);
			assert.deepEqual((await execute({ action: "list", scope: "all" })).details.tasks, expectedTasks, label);
		}
		const emit = bus.emit;
		bus.emit = throws;
		try {
			await assert.rejects(() => execute({ action: "create", title: "No fallback" }), safeFailure, "throwing discovery");
		} finally { bus.emit = emit; }

		respond = (reply) => reply(null);
		const beforeRead = discoveries;
		assert.deepEqual((await execute({ action: "list", scope: "all" })).details.tasks, expectedTasks);
		assert.equal((await execute({ action: "show", id: created.id })).details.task.id, created.id);
		await command.handler(`complete ${created.id}`, ctx);
		assert.equal(discoveries, beforeRead, "reads and user commands do not consult the guard");
		assert.equal((await execute({ action: "show", id: created.id })).details.task.status, "done");
	});

	it("notifies Plan of a manual mutation synchronously for the captured owner before entering the queue", async () => {
		const cwd = await directory();
		const alias = join(cwd, "alias");
		await symlink(cwd, alias, "junction");
		const sessionFile = join(cwd, "manual.jsonl");
		await writeFile(sessionFile, JSON.stringify({ type: "session", id: "manual", cwd }) + "\n");
		const ctx = { ...context(alias, "manual", sessionFile), hasUI: true };
		const owner = captureTaskSession(ctx);
		const bus = createEventBus();
		const { command } = harness(bus);
		const payloads: unknown[] = [];
		let beforeMutation: ReturnType<typeof runSessionOperation> | undefined;
		bus.on(PLAN_REVIEW_CHANNEL, (data) => {
			payloads.push(data);
			// A read queued by the synchronous observer must run before the manual mutation.
			beforeMutation = runSessionOperation(owner, { action: "list", scope: "all" });
		});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const blocker = withFileMutationQueue(owner.filePath!, async () => { entered.resolve(); await release.promise; });
		await entered.promise;
		try {
			const pending = command.handler('create --notes "Private task notes" "Private task title"', ctx);
			const onStack = [...payloads];
			ctx.sessionManager.getSessionId = () => "other-session";
			release.resolve();
			assert.match(await pending, /Created .*: Private task title/);
			assert.deepEqual(onStack, [{ version: 1, kind: "manual-mutation", sessionId: "manual", cwd }]);
			assert.deepEqual(payloads, onStack, "manual commands emit only one data-free notice, not guard discovery");
			assert.deepEqual((await beforeMutation!).tasks, []);
			assert.equal((await loadSessionTasks(owner)).artifact.tasks[0]?.title, "Private task title");
			assert.deepEqual((await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks, []);
		} finally {
			release.resolve();
			await blocker;
			await beforeMutation;
		}
	});

	it("notifies only for parsed manual mutations, including those which subsequently fail", async () => {
		const cwd = await directory();
		const ctx = { ...context(cwd, "manual-filter"), hasUI: true };
		const bus = createEventBus();
		const { command, tool } = harness(bus);
		const payloads: unknown[] = [];
		bus.on(PLAN_REVIEW_CHANNEL, (data) => payloads.push(data));
		const task = (await tool.execute("create", { action: "create", title: "Agent task" }, undefined, undefined, ctx)).details.task;
		await tool.execute("list", { action: "list", scope: "all" }, undefined, undefined, ctx);
		assert.deepEqual(payloads.map((data) => (data as GuardDiscovery).kind), ["guard"], "ordinary tool writes do not emit manual notices");
		payloads.length = 0;
		const before = (await loadSessionTasks(captureTaskSession(ctx))).artifact;
		for (const [args, response] of [
			["", /Agent task/], ["list --all", /Agent task/], [`show ${task.id}`, /Agent task/],
			[`delete ${task.id}`, /Physical deletion is not supported/], ["cleanup", /No eligible orphan/],
			["--help", /Usage:/], ["cleanup -h", /Usage:/], ["create", /Error: create requires a title/],
			["status", /Error: status requires/], ["list --unsupported", /Error: Unknown list option/],
		] as const) {
			assert.match(await command.handler(args, ctx), response, args);
			assert.deepEqual(payloads, [], args);
		}
		await assert.rejects(() => command.handler('create "unterminated', ctx), /Unterminated quoted argument/);
		assert.deepEqual(payloads, []);
		assert.deepEqual((await loadSessionTasks(captureTaskSession(ctx))).artifact, before);

		// A guard that would deny every tool mutation must not be consulted by these user commands.
		onGuardRequest(bus, ({ reply }) => reply(undefined));
		const notices = { version: 1, kind: "manual-mutation", sessionId: "manual-filter", cwd };
		for (const [args, response] of [
			['add "Manual task"', /Created/], [`edit ${task.id} --notes "Manual progress"`, /Updated/],
			[`status ${task.id} in_progress`, /status to in_progress/], [`done ${task.id}`, /status to done/],
			[`reopen ${task.id}`, /status to todo/], [`block ${task.id}`, /status to blocked/],
			[`archive ${task.id}`, /status to archived/], ["complete not-found", /Error: No task exists/],
		] as const) {
			assert.match(await command.handler(args, ctx), response, args);
			assert.deepEqual(payloads.splice(0), [notices], args);
		}
		const final = (await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks;
		assert.equal(final.length, 2);
		assert.equal(final[0].status, "archived");
		assert.equal(final[0].notes, "Manual progress");
	});

	it("preserves manual command behavior when notification delivery fails", async (t) => {
		const cwd = await directory();
		const ctx = { ...context(cwd, "manual-observer"), hasUI: true };
		const bus = createEventBus();
		const { command } = harness(bus);
		const observer = new Error("Observer failed");
		const observed: unknown[] = [];
		const errors = t.mock.method(console, "error", () => {});
		bus.on(PLAN_REVIEW_CHANNEL, (data) => { observed.push(data); throw observer; });
		assert.match(await command.handler('create "Manual task"', ctx), /Created/);
		assert.equal(errors.mock.calls.length, 1, "Pi catches and reports observer failures");
		const [task] = (await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks;
		bus.emit = (_channel, data) => { observed.push(data); throw observer; };
		assert.match(await command.handler(`complete ${task.id}`, ctx), /status to done/);
		assert.deepEqual(observed, Array.from({ length: 2 }, () => ({ version: 1, kind: "manual-mutation", sessionId: "manual-observer", cwd })));
		assert.equal((await loadSessionTasks(captureTaskSession(ctx))).artifact.tasks[0].status, "done");
	});

	it("compares the complete reviewed task list under the mutation queue and preserves intervening changes", async () => {
		for (const persisted of [false, true]) {
			const cwd = await directory();
			const sessionFile = persisted ? join(cwd, "review.jsonl") : undefined;
			if (sessionFile) await writeFile(sessionFile, JSON.stringify({ type: "session", id: "snapshot", cwd }) + "\n");
			const ctx = { ...context(cwd, "snapshot", sessionFile), hasUI: true };
			const owner = captureTaskSession(ctx);
			const bus = createEventBus();
			const { command, tool } = harness(bus);
			const execute = (operation: TaskOperation) => tool.execute("review", operation, undefined, undefined, ctx);
			const target = (await execute({ action: "create", title: "Open work" })).details.task as Task;
			const manual = (await execute({ action: "create", title: "Manual work", status: "in_progress" })).details.task as Task;
			await execute({ action: "create", title: "Archived work", status: "archived" });
			const list = async (): Promise<Task[]> => (await execute({ action: "list", scope: "all" })).details.tasks;
			let expectedTasks = await list();
			onGuardRequest(bus, ({ reply }) => reply({ version: 1, authorize: () => ({ version: 1, expectedTasks, isCurrent: () => true }) }));

			// The visible list is status-sorted, unlike storage. Freeze the snapshot by value, not list identity or order.
			assert.equal(expectedTasks[0].id, manual.id);
			const creating = execute({ action: "create", title: "Reviewed work" });
			expectedTasks[0].notes = "Changed the provider's returned list while queued";
			assert.equal((await creating).details.task.title, "Reviewed work");
			expectedTasks = await list();
			await command.handler(`complete ${target.id}`, ctx);
			const state = async () => owner.filePath ? readFile(owner.filePath, "utf8") : (await loadSessionTasks(owner)).artifact;
			const assertUnchanged = async (operation: TaskOperation) => {
				const before = await state();
				await assert.rejects(() => execute(operation), /snapshot changed/i);
				assert.deepEqual(await state(), before);
			};
			await assertUnchanged({ action: "update", id: target.id, notes: "Do not replace completed row" });
			expectedTasks = await list();
			await command.handler(`update ${manual.id} --notes "Changed manually"`, ctx);
			await assertUnchanged({ action: "create", title: "Do not write with stale unrelated notes" });

			expectedTasks = await list();
			const added = runSessionOperation(owner, { action: "create", title: "Concurrent manual task" });
			const stale = assert.rejects(execute({ action: "create", title: "Stale duplicate" }), /snapshot changed/i);
			const addition = await added;
			await stale;
			assert.deepEqual((await loadSessionTasks(owner)).artifact, addition.artifact);

			// Each canonical field matters, including fields not normally shown in a list's text output.
			const current = await list();
			for (const patch of [
				{ id: "alternative-id" }, { title: "Edited title" }, { notes: "Edited notes" }, { priority: "urgent" },
				{ status: "blocked" }, { dependencies: [target.id] },
				{ created: "2026-01-01T00:00:00.000Z" }, { updated: "2026-01-01T00:00:00.000Z" },
			]) {
				expectedTasks = current.map((task) => task.id === manual.id ? { ...task, ...patch } as Task : task);
				await assertUnchanged({ action: "create", title: "Mismatched field" });
			}
			expectedTasks = current;
			if (owner.filePath) {
				const malformed = "---\ntelos_version: 1\ntasks: [PRIVATE_TASK_CONTENT\n---\n";
				await writeFile(owner.filePath, malformed);
				await assert.rejects(() => execute({ action: "create", title: "Invalid artifact" }), (error: unknown) => {
					assert.match(String(error), /Plan review/i);
					assert.doesNotMatch(String(error), /PRIVATE_TASK_CONTENT/);
					return true;
				});
				assert.equal(await readFile(owner.filePath, "utf8"), malformed);
			}
		}
	});

	it("restricts guarded mutations to new todo tasks and mutable fields on unfinished tasks", async () => {
		const ctx = context(await directory(), "guarded-fields");
		const bus = createEventBus();
		const { tool } = harness(bus);
		const execute = (operation: TaskOperation) => tool.execute("guarded", operation, undefined, undefined, ctx);
		const done = (await execute({ action: "create", title: "Completed work", status: "done" })).details.task as Task;
		const archived = (await execute({ action: "create", title: "Archived work", status: "archived" })).details.task as Task;
		const working = (await execute({ action: "create", title: "In progress", status: "in_progress", notes: "Prior work" })).details.task as Task;
		const list = async (): Promise<Task[]> => (await execute({ action: "list", scope: "all" })).details.tasks;
		let expectedTasks = await list();
		const requests: TaskOperation[] = [];
		onGuardRequest(bus, ({ reply }) => reply({ version: 1, authorize: ({ operation }: { operation: TaskOperation }) => {
			requests.push(operation);
			return { version: 1, expectedTasks, isCurrent: () => true };
		} }));
		const disallowed: TaskOperation[] = [
			{ action: "create", title: "Not todo", status: "done" },
			{ action: "create", title: "Not todo", status: "in_progress" },
			{ action: "create", title: "Not todo", status: "blocked" },
			{ action: "create", title: "Not todo", status: "archived" },
			{ action: "update", id: working.id, title: "Change status", status: "todo" },
			{ action: "update", id: working.id, status: working.status },
			{ action: "update", id: done.id, notes: "Overwrite completed work" },
			{ action: "update", id: archived.id, title: "Overwrite archived work" },
			{ action: "update", id: "not-found", title: "Unknown task" },
			{ action: "update", id: working.id },
			{ action: "status", id: working.id, status: "done" },
			{ action: "complete", id: working.id },
			{ action: "reopen", id: done.id },
			{ action: "block", id: working.id },
			{ action: "archive", id: working.id },
			{ action: "delete", id: working.id },
			{ action: "create", title: "Unknown dependency", dependencies: ["not-found"] },
			{ action: "update", id: working.id, dependencies: [working.id] },
		];
		for (const operation of disallowed) {
			await assert.rejects(() => execute(operation), /Plan review/i, operation.action);
			assert.deepEqual(requests.at(-1), operation, "all non-read tool actions require authorization");
			assert.deepEqual(await list(), expectedTasks);
		}

		const updated = (await execute({ action: "update", id: working.id, title: "Refined work", notes: "", priority: "high", dependencies: [done.id, archived.id] })).details;
		assert.equal(updated.rejected, false);
		assert.equal(updated.task.id, working.id);
		assert.equal(updated.task.status, "in_progress");
		assert.equal(updated.task.created, working.created);
		assert.deepEqual(updated.task.dependencies, [done.id, archived.id]);
		assert.equal(updated.task.notes, "");
		assert.equal(updated.task.priority, "high");
		assert.equal(updated.task.title, "Refined work");
		expectedTasks = await list();
		assert.deepEqual(expectedTasks.filter((task) => task.id !== working.id), [done, archived]);
		const created = (await execute({ action: "create", title: "Another task", status: "todo", dependencies: [working.id] })).details;
		assert.equal(created.rejected, false);
		assert.equal(created.task.status, "todo");
	});

	it("rejects invalid liveness and cancellation before work and while a mutation waits in the queue", async () => {
		const cwd = await directory();
		const sessionFile = join(cwd, "queued.jsonl");
		await writeFile(sessionFile, JSON.stringify({ type: "session", id: "queued", cwd }) + "\n");
		const ctx = context(cwd, "queued", sessionFile);
		const owner = captureTaskSession(ctx);
		const bus = createEventBus();
		const { tool } = harness(bus);
		let isCurrent: () => unknown = () => true;
		let authorizations = 0;
		onGuardRequest(bus, ({ reply }) => reply({ version: 1, authorize: () => {
			authorizations++;
			return { version: 1, expectedTasks: [], isCurrent };
		} }));
		const execute = (signal?: AbortSignal) => tool.execute("queued-call", { action: "create", title: "Never commit" }, signal, undefined, ctx);
		const marker = "PRIVATE_LIVENESS_CONTENT";
		const safeFailure = (error: unknown) => {
			assert.match(String(error), /Plan review/i);
			assert.doesNotMatch(String(error), new RegExp(marker));
			return true;
		};
		for (const invalid of [() => false, () => undefined, () => 1, async () => true, async () => { throw new Error(marker); }, () => { throw new Error(marker); }]) {
			isCurrent = invalid;
			await assert.rejects(() => execute(), safeFailure);
		}
		isCurrent = () => true;
		const aborted = new AbortController();
		aborted.abort(new Error(marker));
		await assert.rejects(() => execute(aborted.signal), safeFailure);

		for (const cancel of ["revoke", "abort"]) {
			let live = true;
			isCurrent = () => live;
			const controller = new AbortController();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const blocker = withFileMutationQueue(owner.filePath!, async () => { entered.resolve(); await release.promise; });
			await entered.promise;
			try {
				const before = authorizations;
				const pending = execute(controller.signal);
				const authorizedBeforeWaiting = authorizations === before + 1;
				if (cancel === "revoke") live = false;
				else controller.abort(new Error(marker));
				release.resolve();
				await assert.rejects(pending, safeFailure);
				assert(authorizedBeforeWaiting, "the permit must be captured before waiting for the file queue");
			} finally {
				release.resolve();
				await blocker;
			}
		}
		assert.equal((await loadSessionTasks(owner)).existed, false);
		assert.deepEqual(await readdir(cwd), ["queued.jsonl"], "cancelled queued mutations must not prepare a task file");
	});

	it("checks the permit at the durable rename boundary and cleans the prepared temporary on revocation or abort", async (t) => {
		const cwd = await directory();
		const sessionFile = join(cwd, "commit.jsonl");
		await writeFile(sessionFile, JSON.stringify({ type: "session", id: "commit", cwd }) + "\n");
		const ctx = context(cwd, "commit", sessionFile);
		const owner = captureTaskSession(ctx);
		const filePath = owner.filePath!;
		const bus = createEventBus();
		const { tool } = harness(bus);
		const execute = (operation: TaskOperation, signal?: AbortSignal) => tool.execute("durable", operation, signal, undefined, ctx);
		const task = (await execute({ action: "create", title: "Manual progress", status: "in_progress", notes: "Keep" })).details.task as Task;
		const expectedTasks = (await execute({ action: "list", scope: "all" })).details.tasks;
		let live = true;
		onGuardRequest(bus, ({ reply }) => reply({ version: 1, authorize: () => ({ version: 1, expectedTasks, isCurrent: () => live }) }));
		const before = await readFile(filePath, "utf8");
		const originalFiles = await readdir(dirname(filePath));
		const fs = (await import("node:fs/promises")).default;
		const { syncBuiltinESMExports } = await import("node:module");
		const originalLstat = fs.lstat;
		for (const cancel of ["revoke", "abort"]) {
			live = true;
			const controller = new AbortController();
			let prepared = false;
			const mock = t.mock.method(fs, "lstat", async (...args: Parameters<typeof fs.lstat>) => {
				const info = await originalLstat(...args);
				// Revoke during the final awaited path check, with the exclusive temporary already written.
				if (args[0] === filePath && (await readdir(dirname(filePath))).some((name) => name.startsWith(".telos-") && name.endsWith(".tmp"))) {
					prepared = true;
					if (cancel === "revoke") live = false;
					else controller.abort();
				}
				return info;
			});
			syncBuiltinESMExports();
			try {
				const operation: TaskOperation = cancel === "revoke" ? { action: "create", title: "Cancelled create" } : { action: "update", id: task.id, notes: "Cancelled update" };
				await assert.rejects(() => execute(operation, controller.signal), /Plan review/i);
				assert(prepared, "test must reach the final path check after preparing the temporary file");
				assert.equal(await readFile(filePath, "utf8"), before);
				assert.deepEqual(await readdir(dirname(filePath)), originalFiles);
			} finally { mock.mock.restore(); syncBuiltinESMExports(); }
		}

		live = true;
		const controller = new AbortController();
		const originalRename = fs.rename;
		const renameMock = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
			await originalRename(...args);
			if (args[1] === filePath) { live = false; controller.abort(); }
		});
		syncBuiltinESMExports();
		try {
			const result = await execute({ action: "update", id: task.id, notes: "Committed refinement" }, controller.signal);
			assert.equal(result.details.rejected, false, "revocation after commit cannot turn a committed write into a rejection");
			assert.deepEqual((await loadSessionTasks(owner)).artifact.tasks, [result.details.task]);
			assert.equal(result.details.task.status, "in_progress");
			assert.deepEqual(await readdir(dirname(filePath)), originalFiles);
		} finally { renameMock.mock.restore(); syncBuiltinESMExports(); }
	});
});

describe("Telos command/tool integration", () => {
	it("restores progress in the footer on resume and clears it on shutdown", async () => {
		const cwd = await directory();
		const ctx = withFooter(context(cwd, "saved", join(cwd, "saved.jsonl")), (color, text) => `<${color}>${text}</${color}>`);
		const session = captureTaskSession(ctx);
		for (const status of ["blocked", "todo", "in_progress", "done", "done", "archived"] as const) {
			await runSessionOperation(session, { action: "create", title: status, status });
		}
		const { events } = harness();
		await events.get("session_start")!({ reason: "resume" }, ctx);
		assert.equal(ctx.statuses.get("telos"), "Tasks · <muted>□ 1</muted> · <accent>▣ 1</accent> · <success>■ 2</success>");
		await events.get("session_shutdown")!({ reason: "new" }, ctx);
		assert.equal(ctx.statuses.has("telos"), false);
	});

	it("updates footer counts after tool and command changes and hides an empty checklist", async () => {
		const ctx = withFooter(context(await directory(), "memory"));
		const { command, tool, events } = harness();
		await events.get("session_start")!({ reason: "startup" }, ctx);
		assert.equal(ctx.statuses.has("telos"), false);

		const created = await tool.execute("create", { action: "create", title: "Write docs" }, undefined, undefined, ctx);
		const id = created.details.task.id;
		assert.equal(ctx.statuses.get("telos"), "Tasks · □ 1 · ▣ 0 · ■ 0");
		await command.handler(`block ${id}`, ctx);
		assert.equal(ctx.statuses.get("telos"), "Tasks · □ 0 · ▣ 0 · ■ 0");
		await command.handler(`status ${id} in_progress`, ctx);
		assert.equal(ctx.statuses.get("telos"), "Tasks · □ 0 · ▣ 1 · ■ 0");
		await tool.execute("finish", { action: "complete", id }, undefined, undefined, ctx);
		assert.equal(ctx.statuses.get("telos"), "Tasks · □ 0 · ▣ 0 · ■ 1");
		await command.handler(`archive ${id}`, ctx);
		assert.equal(ctx.statuses.has("telos"), false);
	});

	it("routes command and tool to the same session and labels memory-only results", async () => {
		const cwd = await directory();
		const { command, tool } = harness();
		const a = context(cwd, "a");
		const b = context(cwd, "b");
		const created = await command.handler('create "Session A task"', a);
		assert.match(created, /memory-only/);
		const listed = await tool.execute("call", { action: "list" }, undefined, undefined, a);
		assert.match(listed.content[0].text, /Session A task/);
		assert.match(listed.content[0].text, /memory-only/);
		const other = await tool.execute("other", { action: "list" }, undefined, undefined, b);
		assert.match(other.content[0].text, /No active tasks/);
		assert.doesNotMatch(other.content[0].text, /Session A task/);
		const plain = await command.handler("", a);
		assert.match(plain, /Session A task/);
		assert.deepEqual(await readdir(cwd), []);
	});

	it("preserves ephemeral tasks through reload but releases them on session replacement", async () => {
		const cwd = await directory();
		const { command, events } = harness();
		const ctx = context(cwd, "lifecycle");
		await command.handler('create "Retain for reload"', ctx);
		await events.get("session_shutdown")!({ reason: "reload" }, ctx);
		assert.match(await command.handler("list", ctx), /Retain for reload/);
		await events.get("session_shutdown")!({ reason: "new" }, ctx);
		assert.doesNotMatch(await command.handler("list", ctx), /Retain for reload/);
	});

	it("mounts the session snapshot, refreshes it while open, and closes on runtime shutdown", { timeout: 5000 }, async () => {
		const cwd = await directory();
		const { command, events } = harness();
		const ctx = withFooter(context(cwd, "live"));
		await events.get("session_start")!({ reason: "startup" }, ctx);
		const owner = captureTaskSession(ctx);
		const initial = await runSessionOperation(owner, { action: "create", title: "Before mount" });
		let component: any;
		let renders = 0;
		let mounted!: () => void;
		let rendered!: () => void;
		const mounting = new Promise<void>((resolve) => { mounted = resolve; });
		const rendering = new Promise<void>((resolve) => { rendered = resolve; });
		let footerAtMount: string | undefined;
		const interactive = { ...ctx, ui: {
			...ctx.ui,
			custom: async (factory: any) => {
				footerAtMount = ctx.statuses.get("telos");
				// A write between initial loading and mounting must be caught immediately.
				await runSessionOperation(owner, { action: "update", id: initial.task!.id, title: "After mount", status: "in_progress" });
				return new Promise<void>((done) => {
					component = factory({ requestRender: () => { renders++; rendered(); } }, { fg: (_: string, text: string) => text }, {}, done);
					assert.match(component.render(120).join("\n"), /Before mount/);
					mounted();
				});
			},
		} };
		const running = command.handler("", interactive);
		await mounting;
		await rendering;
		assert(component, "custom screen was mounted");
		assert.match(component.render(120).join("\n"), /After mount/);
		assert.equal(footerAtMount, "Tasks · □ 1 · ▣ 0 · ■ 0");
		assert.equal(ctx.statuses.get("telos"), "Tasks · □ 0 · ▣ 1 · ■ 0");
		assert.match(component.render(120).join("\n"), /Ephemeral session/);
		assert(events.has("session_shutdown"));
		await events.get("session_shutdown")!({ type: "session_shutdown", reason: "new" }, interactive);
		await running;
		const count = renders;
		component.updateTasks([]);
		assert.equal(renders, count, "disposed screen ignores late updates");
		assert.deepEqual(await readdir(cwd), []);
	});

	it("applies the configured visible count to the open task screen", async (t) => {
		const cwd = await directory();
		const { command } = harness();
		const ctx = context(cwd, "configured-view");
		const owner = captureTaskSession(ctx);
		for (let i = 0; i < 12; i++) await runSessionOperation(owner, { action: "create", title: `Task ${i}` });
		const fs = (await import("node:fs/promises")).default;
		const { syncBuiltinESMExports } = await import("node:module");
		const originalRead = fs.readFile;
		const mock = t.mock.method(fs, "readFile", async (...args: Parameters<typeof fs.readFile>) => {
			if (args[0] === join(cwd, ".pi", "telos.json")) return '{"visibleTaskCount":3}';
			return originalRead(...args);
		});
		syncBuiltinESMExports();
		let component: any;
		let mounted!: () => void;
		const mounting = new Promise<void>((resolve) => { mounted = resolve; });
		let running: Promise<unknown> | undefined;
		try {
			running = command.handler("", { ...ctx, hasUI: true, mode: "tui", ui: {
				notify: () => {},
				custom: (factory: any) => new Promise<void>((done) => {
					component = factory({ requestRender: () => {} }, { fg: (_: string, text: string) => text }, {}, done);
					mounted();
				}),
			} });
			await mounting;
			await new Promise<void>((resolve) => setImmediate(resolve));
			const lines = component.render(120);
			assert.equal(lines.filter((line: string) => line.includes("TSK-")).length, 3);
			assert(lines.join("\n").includes("1–3 of 12"));
		} finally {
			component?.handleInput("q");
			await running;
			mock.mock.restore();
			syncBuiltinESMExports();
		}
	});

	it("uses text output instead of a terminal screen for RPC clients", async () => {
		const cwd = await directory();
		const { command } = harness();
		const ctx = context(cwd, "rpc");
		await runSessionOperation(captureTaskSession(ctx), { action: "create", title: "RPC task" });
		let text = "";
		await command.handler("", { ...ctx, hasUI: true, mode: "rpc", ui: {
			notify: (value: string) => { text = value; },
			custom: () => { throw new Error("RPC cannot render custom terminal screens"); },
		} });
		assert.match(text, /RPC task/);
	});

	it("previews cleanup, requires confirmation, and never deletes without UI", async () => {
		const cwd = await directory();
		const sessionFile = join(cwd, "old-session.jsonl");
		await writeFile(sessionFile, JSON.stringify({ type: "session", id: "old", cwd }) + "\n");
		const old = captureTaskSession(context(cwd, "old", sessionFile));
		await runSessionOperation(old, { action: "create", title: "Orphan task" });
		await unlink(sessionFile);
		const bus = createEventBus();
		const { command, tool } = harness(bus);
		const reviewEvents: unknown[] = [];
		bus.on(PLAN_REVIEW_CHANNEL, (data) => reviewEvents.push(data));
		const current = context(cwd, "current", join(cwd, "current.jsonl"));
		const noUI = await command.handler("cleanup", current);
		assert.match(noUI, /confirmation|interactive/i);
		assert.equal((await readdir(join(cwd, ".pi", "telos", "sessions"))).length, 1);
		let approved = false;
		let preview = "";
		const interactive = { ...current, hasUI: true, mode: "tui", ui: {
			notify: () => {},
			confirm: async (_title: string, message: string) => { preview = message; return approved; },
		} };
		await command.handler("cleanup", interactive);
		assert.match(preview, /old-session\.jsonl/);
		assert.match(preview, /moved|restore/i);
		assert.equal((await readdir(join(cwd, ".pi", "telos", "sessions"))).length, 1);
		approved = true;
		const result = await command.handler("cleanup", interactive);
		assert.match(result, /1 deleted/);
		assert.deepEqual(await readdir(join(cwd, ".pi", "telos", "sessions")), []);
		assert.equal(tool.parameters.properties.action.enum.includes("cleanup"), false);
		assert.deepEqual(reviewEvents, [], "Confirmed orphan cleanup does not mutate the active owner's checklist");
	});
});
