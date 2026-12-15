import assert from 'node:assert/strict';
import * as piAi from '@earendil-works/pi-ai';
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// The scripted provider must not cause any background naming request.
const previousOffline = process.env.PI_OFFLINE;
process.env.PI_OFFLINE = 'true';
after(() => {
  if (previousOffline === undefined) delete process.env.PI_OFFLINE;
  else process.env.PI_OFFLINE = previousOffline;
});

const PLAN_EXTENSION_PATH = fileURLToPath(new URL('../extensions/plan-theme.ts', import.meta.url));
const PLAN_CONTENT =
  '# Plan: Preserve exact published bytes\r\n\r\n## Goal\r\nTest the café checklist.\r\n';
const EMPTY_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

type TestAssistantContent =
  | { type: 'text'; text: string }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> };

function textResponse(text: string) {
  return response([{ type: 'text', text }], 'stop');
}

function toolResponse(id: string, name: string, args: Record<string, unknown>) {
  return response([{ type: 'toolCall', id, name, arguments: args }], 'toolUse');
}

function response(content: TestAssistantContent[], stopReason: 'stop' | 'toolUse') {
  const message = {
    role: 'assistant',
    content,
    stopReason,
    usage: EMPTY_USAGE,
    api: 'plan-test-api',
    provider: 'plan-test-provider',
    model: 'plan-test-model',
    timestamp: Date.now(),
  };
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: 'done', reason: stopReason, message };
    },
    async result() {
      return message;
    },
  };
}

function latestState(manager: SessionManager): Record<string, unknown> | undefined {
  return manager
    .getEntries()
    .findLast((entry) => entry.type === 'custom' && entry.customType === 'plan-theme-state')
    ?.data as Record<string, unknown> | undefined;
}

async function lifecyclePrompt(
  session: Awaited<ReturnType<typeof createAgentSession>>['session'],
  text: string,
) {
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout>;
  const settled = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Lifecycle dispatch did not settle')), 5000);
    unsubscribe = session.subscribe((event) => {
      if (event.type === 'agent_settled') resolve();
    });
  });
  try {
    await session.prompt(text);
    await settled;
  } finally {
    clearTimeout(timer!);
    unsubscribe();
  }
}

async function createTelosFixture(cwd: string): Promise<string> {
  const root = join(cwd, 'pithos.telos');
  await mkdir(join(root, 'extensions'), { recursive: true });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({
      name: '@pithos-kit/telos',
      version: '0.4.0',
      type: 'module',
      pi: { extensions: ['./extensions'] },
    }),
  );
  await writeFile(
    join(root, 'extensions/index.ts'),
    `export default function(pi) {
	pi.registerTool({
		name: "telos_tasks", label: "Telos Tasks", description: "Review the session checklist",
		parameters: { type: "object", properties: { action: { type: "string" }, scope: { type: "string" } }, required: ["action"] },
		async execute(_id, args) {
			if (args.action !== "list" || args.scope !== "all") throw Error("Expected a complete task list request");
			return { content: [{ type: "text", text: "TSK-12345678 [todo] (medium) Test the checklist" }], details: { rejected: false, tasks: [{ id: "TSK-12345678", title: "Test the checklist", status: "todo", priority: "medium", notes: "", dependencies: [], created: "2026-01-01T00:00:00.000Z", updated: "2026-01-01T00:00:00.000Z" }] } };
		},
	});
}
`,
  );
  return root;
}

it('reviews the exact exit publication with genuine Telos on the next model request before restoring implementation tools', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-plan-task-review-agent-'));
  const agentDir = join(cwd, 'agent');
  let session: Awaited<ReturnType<typeof createAgentSession>>['session'] | undefined;
  try {
    await mkdir(agentDir);
    const telosPath = await createTelosFixture(cwd);
    const settingsManager = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    const modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, 'auth.json'),
      modelsPath: null,
    });
    const sessionManager = SessionManager.inMemory(cwd);
    let reviewRequestObserved = false;
    let challenge: string | undefined;
    const responses = [
      () =>
        toolResponse('checkpoint', 'update_plan_draft', {
          content: PLAN_CONTENT,
          expectedRevision: 0,
        }),
      () => textResponse('Checkpoint recorded.'),
      () => toolResponse('publication', 'create_plan', { revision: 1 }),
      (context: {
        tools?: Array<{ name: string }>;
        messages: Array<{ role: string; content?: unknown }>;
      }) => {
        reviewRequestObserved = true;
        assert.equal(latestState(sessionManager)?.active, true);
        // Current Pi exposes tool declarations via transcript system deltas;
        // 0.83 puts them directly on the provider's context.
        const { getCurrentTools } = piAi as unknown as {
          getCurrentTools?: (messages: readonly { role: string }[]) => Array<{ name: string }>;
        };
        const tools = context.tools ?? getCurrentTools?.(context.messages);
        assert.ok(
          tools?.some((tool) => tool.name === 'telos_tasks'),
          'Telos must be available in the next request',
        );
        assert.equal(
          tools.some((tool) => tool.name === 'bash' || tool.name === 'write'),
          false,
        );
        const projection = context.messages.find(
          (message) =>
            message.role === 'user' &&
            Array.isArray(message.content) &&
            message.content.some(
              (part) =>
                part.type === 'text' && part.text.startsWith('[PLAN PUBLICATION TASK REVIEW]'),
            ),
        );
        assert.ok(
          Array.isArray(projection?.content) &&
            projection.content.some((part) => part.type === 'text' && part.text === PLAN_CONTENT),
          'review projection contains the exact published Markdown, not just the earlier checkpoint',
        );
        challenge = /PLAN_TASK_REVIEW ([a-f0-9-]+) already-covered/u.exec(
          JSON.stringify(projection),
        )?.[1];
        assert.ok(challenge, 'review must carry a fresh acknowledgement challenge');
        return toolResponse('complete-list', 'telos_tasks', { action: 'list', scope: 'all' });
      },
      () => {
        assert.equal(
          latestState(sessionManager)?.active,
          true,
          'a successful list is not yet review settlement',
        );
        assert.equal(session?.getActiveToolNames().includes('bash'), false);
        return textResponse(
          `The existing checklist already covers the published work.\nPLAN_TASK_REVIEW ${challenge} already-covered`,
        );
      },
    ];
    const providerErrors: unknown[] = [];
    modelRuntime.registerProvider('plan-test-provider', {
      name: 'Plan test provider',
      baseUrl: 'http://localhost:0',
      apiKey: 'test-key',
      api: 'plan-test-api',
      models: [
        {
          id: 'plan-test-model',
          name: 'Plan test model',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128_000,
          maxTokens: 4_096,
        },
      ],
      streamSimple: (_model, context) => {
        try {
          const next = responses.shift();
          if (!next) throw new Error('No queued task review response');
          return next(context as never) as never;
        } catch (error) {
          // Pi converts provider assertions into assistant errors; retain
          // their diagnostics instead of reporting only unused responses.
          providerErrors.push(error);
          throw error;
        }
      },
    });
    const model = modelRuntime.getModel('plan-test-provider', 'plan-test-model');
    assert.ok(model);
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager,
      additionalExtensionPaths: [PLAN_EXTENSION_PATH, telosPath],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: 'Base test prompt.',
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    ({ session } = await createAgentSession({
      cwd,
      agentDir,
      model,
      modelRuntime,
      resourceLoader,
      sessionManager,
      settingsManager,
    }));
    const errors: unknown[] = [];
    await session.bindExtensions({
      mode: 'rpc',
      uiContext: {
        select: async (_title: string, choices: string[]) =>
          choices.find((choice) => choice === 'Create plan'),
        confirm: async () => true,
        notify() {},
        setFooter() {},
        setStatus() {},
      } as never,
      onError: (error) => errors.push(error),
    });
    assert.ok(session.getAllTools().some((tool) => tool.name === 'telos_tasks'));
    const originalTools = ['read', 'bash'];
    session.setActiveToolsByName(originalTools);
    await session.prompt('/plan');
    assert.equal(session.getActiveToolNames().includes('telos_tasks'), false);
    await session.prompt('Record an exact planning checkpoint.');
    await lifecyclePrompt(session, '/plan exit');
    const final = latestState(sessionManager);
    assert.equal(await readFile(join(cwd, final?.publishedPath as string), 'utf8'), PLAN_CONTENT);
    assert.ok(
      reviewRequestObserved,
      `an approved exit publication must not settle before Telos review: ${JSON.stringify({ final, tools: session.getAllTools().filter((tool) => tool.name === 'telos_tasks'), errors })}`,
    );
    assert.deepEqual(providerErrors, []);
    assert.equal(responses.length, 0);
    assert.deepEqual(errors, []);
    assert.equal(final?.active, false);
    assert.equal(
      (final?.taskReview as { outcome?: string } | undefined)?.outcome,
      'already-covered',
    );
    assert.deepEqual(session.getActiveToolNames(), originalTools);
  } finally {
    session?.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});
