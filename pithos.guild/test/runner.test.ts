import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import {
  promises as fsPromises,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir as osTmpdir } from 'node:os';
// macOS tmpdir() is a /var symlink; the code under test requires canonical paths.
const tmpdir = () => realpathSync(osTmpdir());
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { GUILD_ROLE_PROFILES, GUILD_ROLE_DEFINITIONS, GUILD_ROLES } from '../src/agents';
import {
  applyJsonEvent,
  createEmptyGuildRoleRunResult,
  createChildEventReducer,
  getRunFailure,
  runGuildRole,
  runGuildRoleWithPackageRootForTest,
  truncateUtf8,
} from '../src/runner';
import { createGuildTraceRecorder } from '../src/trace-recorder.ts';
import type { GuildContextUsage } from '../src/context-usage.ts';

interface CapturedCanonicalRun {
  args: string[];
  basePromptPath: string;
  basePrompt: string;
  basePromptMode: number;
  roleProfilePromptPath: string;
  roleProfilePrompt: string;
  roleProfilePromptMode: number;
  nativeBinding?: Record<string, string | undefined>;
  envelope: unknown;
}

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'pi-guild-runner-test-'));
  temporaryDirectories.push(directory);
  return directory;
}

async function waitForFile(filePath: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (existsSync(filePath)) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function captureCanonicalRun(
  options: Parameters<typeof runGuildRole>[0],
  protocol = true,
  tail = '',
  packageRoot?: string,
): Promise<{ capture: CapturedCanonicalRun; result: Awaited<ReturnType<typeof runGuildRole>> }> {
  const directory = temporaryDirectory();
  const childPath = join(directory, 'capture-child.mjs');
  const capturePath = join(directory, 'capture.json');
  writeFileSync(
    childPath,
    `
import { readFileSync, statSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const basePromptPath = option("--system-prompt");
const roleProfilePromptPath = option("--append-system-prompt");
writeFileSync(process.env.GUILD_RUNNER_CAPTURE_PATH, JSON.stringify({
  args,
  envelope: JSON.parse(readFileSync(process.env.GUILD_TASK_FILE, "utf8")),
  basePromptPath,
  basePrompt: readFileSync(basePromptPath, "utf8"),
  basePromptMode: statSync(basePromptPath).mode & 0o777,
  roleProfilePromptPath,
  roleProfilePrompt: readFileSync(roleProfilePromptPath, "utf8"),
  roleProfilePromptMode: statSync(roleProfilePromptPath).mode & 0o777,
  nativeBinding: Object.fromEntries(["GUILD_EVAL_CHILD_ID", "GUILD_EVAL_CHILD_RUN_ID", "GUILD_EVAL_CHILD_ROLE", "GUILD_EVAL_CHILD_PROFILE", "GUILD_EVAL_CHILD_TASK_DIGEST"].map(key => [key, process.env[key]])),
}));
const emit = event => process.stdout.write(JSON.stringify(event) + "\\n");
const task = JSON.parse(readFileSync(process.env.GUILD_TASK_FILE, "utf8"));
const {task: text, practices, ...header} = task;
const payloads = {explorer: {observations: [], unknowns: []}, architect: {decisions: [], contracts: [], handoff: []}, coder: {changes: [], verification: []}, reviewer: {scope: [], findings: [], verdict: "Approve"}, writer: {artifacts: [{path: "docs/article.md", description: "Draft"}], sources: [], checks: []}};
const required = task.practices.length > 0;
const report = {...header, taskOutcome: required ? "blocked" : "succeeded", compliance: required ? [{id: "tdd", policy: "required", phase: "red", status: "blocked", reason: "No test execution", limitations: ["No red"]}] : [], summary: "Captured", blockers: required ? ["Tests unavailable"] : [], limitations: [], payload: payloads[task.role]};
if (${protocol}) emit({type: "message_end", message: {role: "custom", customType: "guild-protocol-ready", details: {protocol: task.protocol, version: 2, runId: task.runId, taskId: task.taskId, tools: option("--tools").split(",")}}});
process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolName: "read" }) + "\\n");
process.stdout.write(JSON.stringify({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta: "Streamed" },
}) + "\\n");
if (text === "Context snapshot") emit({type: "entry_appended", entry: {type: "custom", customType: "guild-context-window", data: 32000}});
process.stdout.write(JSON.stringify({
  type: "message_end",
  message: {
    role: "assistant",
    model: "captured-model",
    stopReason: "stop",
    content: [{ type: "text", text: "Captured" }],
    usage: { input: 3, output: 2, totalTokens: 5 },
  },
}) + "\\n");
if (${protocol}) {
 emit({type: "message_end", message: {role: "assistant", content: [{type: "toolCall", name: "guild_submit_result", id: "submit", arguments: report}]}});
 emit({type: "tool_execution_start", toolName: "guild_submit_result", toolCallId: "submit", args: report});
 emit({type: "tool_execution_end", toolName: "guild_submit_result", toolCallId: "submit", isError: false, result: {details: report}});
}
${tail}
emit({type: "agent_settled"});
`,
  );

  const previousScript = process.argv[1];
  const previousCapturePath = process.env.GUILD_RUNNER_CAPTURE_PATH;
  process.argv[1] = childPath;
  process.env.GUILD_RUNNER_CAPTURE_PATH = capturePath;
  try {
    const result = await (packageRoot
      ? runGuildRoleWithPackageRootForTest(options, packageRoot)
      : runGuildRole(options));
    return {
      capture: JSON.parse(readFileSync(capturePath, 'utf8')) as CapturedCanonicalRun,
      result,
    };
  } finally {
    if (previousScript === undefined) process.argv.splice(1, 1);
    else process.argv[1] = previousScript;
    if (previousCapturePath === undefined) delete process.env.GUILD_RUNNER_CAPTURE_PATH;
    else process.env.GUILD_RUNNER_CAPTURE_PATH = previousCapturePath;
  }
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    rmSync(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe('canonical role/profile child invocation', () => {
  it('publishes the paired context snapshot even when JSON events arrive in one burst', async () => {
    const readings: Array<GuildContextUsage | undefined> = [];
    const { result } = await captureCanonicalRun({
      role: 'reviewer',
      profile: 'general',
      task: 'Context snapshot',
      cwd: process.cwd(),
      projectTrusted: false,
      onUpdate: (update) => readings.push(update.contextUsage),
    });
    assert.equal(result.status, 'completed', result.errorMessage);
    assert.ok(readings.some((value) => value?.tokens === 5 && value.contextWindow === 32000));
    assert.equal(readings.at(-1), undefined, 'the last reply did not report usage');
  });

  it('projects only requested practices into the host envelope and retains blocked reports', async () => {
    const practices = [{ id: 'tdd' as const, policy: 'required' as const, phase: 'red' as const }];
    const { capture, result } = await captureCanonicalRun({
      role: 'coder',
      profile: 'typescript',
      task: ' Preserve ',
      practices,
      cwd: process.cwd(),
      projectTrusted: false,
    });
    assert.deepEqual((capture.envelope as any).practices, practices);
    assert.equal((capture.envelope as any).task, ' Preserve ');
    assert.equal(result.status, 'completed');
    assert.equal(result.report?.taskOutcome, 'blocked');
    assert.deepEqual(result.report?.compliance[0]?.phase, 'red');
  });

  it('optionally observes raw child transport with correlated lifecycle without changing the report', async () => {
    const observations: any[] = [];
    const telemetry = channel('pithos.guild.child');
    const collect = (event: unknown) => {
      observations.push(event);
    };
    telemetry.subscribe(collect);
    try {
      const { result } = await captureCanonicalRun({
        role: 'reviewer',
        profile: 'typescript',
        task: 'Inspect',
        cwd: process.cwd(),
        projectTrusted: true,
        runId: 'parent-tool-1',
      });
      assert.equal(observations[0]?.type, 'start');
      assert.equal(observations.at(-1)?.type, 'end');
      assert.equal(observations.at(-1)?.exitCode, 0);
      assert.equal(observations.at(-1)?.aborted, false);
      assert.ok(
        observations.every(
          (e) => e.runId === 'parent-tool-1' && e.role === 'reviewer' && e.profile === 'typescript',
        ),
      );
      assert.equal(new Set(observations.map((e) => e.childId)).size, 1);
      assert.deepEqual(
        observations.map((e) => e.sequence),
        observations.map((_, i) => i),
      );
      const stdout = Buffer.concat(
        observations.filter((e) => e.type === 'stdout').map((e) => Buffer.from(e.base64, 'base64')),
      ).toString('utf8');
      assert.match(stdout, /guild-protocol-ready/);
      assert.match(stdout, /tool_execution_start/);
      assert.match(stdout, /"input":3/);
      assert.match(result.output, /Captured/);
      assert.equal(result.status, 'completed');
      assert.equal('observations' in result, false);
    } finally {
      telemetry.unsubscribe(collect);
    }
  });

  it("records the real runner's child transport as a session trace when enabled", async () => {
    const root = mkdtempSync(join(tmpdir(), 'guild-runner-trace-'));
    const recorder = createGuildTraceRecorder({ env: { PITHOS_GUILD_TRACE: '1' } })!;
    recorder.bind('parent-tool-trace', { sessionDir: root, sessionId: 'session-trace' });
    try {
      const { result } = await captureCanonicalRun({
        role: 'reviewer',
        profile: 'typescript',
        task: 'Inspect',
        cwd: process.cwd(),
        projectTrusted: true,
        runId: 'parent-tool-trace',
      });
      assert.equal(result.status, 'completed');
      const [file] = (await fsPromises.readdir(join(root, 'guild', 'session-trace'))).map((name) =>
        join(root, 'guild', 'session-trace', name),
      );
      const records = readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(records[0].kind, 'header');
      assert.equal(records[0].runId, 'parent-tool-trace');
      assert.equal(records.at(-1).kind, 'end');
      assert.equal(records.at(-1).exitCode, 0);
      const types = records
        .filter((record) => record.kind === 'event')
        .map((record) => record.event.type);
      assert.ok(types.includes('tool_execution_start'));
      assert.ok(types.includes('message_end'));
      assert.ok(!types.includes('message_update'));
    } finally {
      recorder.dispose();
    }
  });

  it('passes candidate child identity to the inherited native preload without exposing the raw task', async () => {
    const observations: any[] = [],
      telemetry = channel('pithos.guild.child'),
      collect = (event: unknown) => observations.push(event);
    const prior = process.env.GUILD_EVAL_NATIVE_CONFIG;
    process.env.GUILD_EVAL_NATIVE_CONFIG = '/retained/native-config.json';
    telemetry.subscribe(collect);
    try {
      const task = 'Inspect private child scope',
        { capture } = await captureCanonicalRun({
          role: 'architect',
          profile: 'dotnet',
          task,
          cwd: process.cwd(),
          projectTrusted: true,
          runId: 'handover-7',
        });
      const taskDigest = createHash('sha256').update(JSON.stringify(task)).digest('hex'),
        childId = observations[0].childId;
      assert.deepEqual(capture.nativeBinding, {
        GUILD_EVAL_CHILD_ID: childId,
        GUILD_EVAL_CHILD_RUN_ID: 'handover-7',
        GUILD_EVAL_CHILD_ROLE: 'architect',
        GUILD_EVAL_CHILD_PROFILE: 'dotnet',
        GUILD_EVAL_CHILD_TASK_DIGEST: taskDigest,
      });
      assert.ok(observations.every((event) => event.taskDigest === taskDigest));
      assert.doesNotMatch(JSON.stringify(capture.nativeBinding), /Inspect private child scope/);
    } finally {
      telemetry.unsubscribe(collect);
      if (prior === undefined) delete process.env.GUILD_EVAL_NATIVE_CONFIG;
      else process.env.GUILD_EVAL_NATIVE_CONFIG = prior;
    }
  });

  it('closes an observed setup failure without inventing a process exit or usage', async () => {
    const events: any[] = [];
    const telemetry = channel('pithos.guild.child');
    const collect = (event: unknown) => {
      events.push(event);
    };
    telemetry.subscribe(collect);
    try {
      const result = await runGuildRole({
        role: 'missing-role' as any,
        profile: 'general',
        task: 'Cannot load prompt',
        cwd: process.cwd(),
        projectTrusted: true,
      });
      assert.equal(result.status, 'failed');
      assert.deepEqual(
        events.map((e) => e.type),
        ['start', 'end'],
      );
      assert.equal(events[1].exitCode, null);
      assert.equal('usage' in events[1], false);
    } finally {
      telemetry.unsubscribe(collect);
    }
  });

  it('enforces isolation and role-owned tools without runtime source, tool, or prompt overrides', async () => {
    const task = 'Review --tools ownership without rewriting this free-form task';
    const overrideSentinel = 'CALLER_OVERRIDE_MUST_NOT_APPEAR';
    const callerOptions = {
      role: 'reviewer',
      profile: 'typescript',
      task,
      cwd: process.cwd(),
      model: 'openai-codex/gpt-5.6-sol',
      thinkingLevel: 'xhigh',
      projectTrusted: true,
      source: 'project',
      tools: ['write', 'bash'],
      systemPrompt: overrideSentinel,
      rolePrompt: overrideSentinel,
      profilePrompt: overrideSentinel,
    } as const;
    const { capture, result } = await captureCanonicalRun(callerOptions);

    assert.deepEqual(capture.args, [
      '--mode',
      'json',
      '-p',
      '--no-session',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-context-files',
      '--approve',
      '--tools',
      [...GUILD_ROLE_DEFINITIONS.reviewer.tools, 'guild_submit_result'].join(','),
      '--extension',
      resolve(import.meta.dirname, '../src/child-protocol.ts'),
      '--model',
      'openai-codex/gpt-5.6-sol',
      '--thinking',
      'xhigh',
      '--system-prompt',
      capture.basePromptPath,
      '--append-system-prompt',
      capture.roleProfilePromptPath,
      `Task: ${task}`,
    ]);
    assert.deepEqual(GUILD_ROLE_DEFINITIONS.reviewer.tools, [
      'read',
      'grep',
      'find',
      'ls',
      'git_read',
    ]);
    assert.equal(GUILD_ROLE_DEFINITIONS.reviewer.tools.includes('bash'), false);
    assert.equal(capture.basePrompt.includes(overrideSentinel), false);
    assert.equal(capture.roleProfilePrompt.includes(overrideSentinel), false);
    assert.equal('source' in result, false);
    assert.equal('memberSource' in result, false);
    assert.match(result.output, /Captured/);
    assert.equal(result.status, 'completed');
    assert.equal(result.usage.contextTokens, 5);
  });

  it('gives coders write tools while omitting model settings and denying untrusted approval', async () => {
    const { capture } = await captureCanonicalRun({
      role: 'coder',
      profile: 'angular',
      task: 'Implement the focused change',
      cwd: process.cwd(),
      projectTrusted: false,
    });
    const toolsFlag = capture.args.indexOf('--tools');

    assert.equal(
      capture.args[toolsFlag + 1],
      'read,grep,find,ls,edit,write,bash,guild_submit_result',
    );
    assert.deepEqual(GUILD_ROLE_DEFINITIONS.coder.tools, [
      'read',
      'grep',
      'find',
      'ls',
      'edit',
      'write',
      'bash',
    ]);
    assert.ok(capture.args.includes('--no-approve'));
    assert.equal(capture.args.includes('--approve'), false);
    assert.equal(capture.args.includes('--model'), false);
    assert.equal(capture.args.includes('--thinking'), false);
  });

  it('injects only the selected complete package core after role/profile guidance with receipts and unchanged ceilings', async () => {
    const required = [{ id: 'tdd' as const, policy: 'required' as const, phase: 'red' as const }];
    for (const [role, practices, ids] of [
      ['coder', required, ['tdd', 'code-comments']],
      ['reviewer', [], ['code-review-standards']],
      ['coder', [], ['code-comments']],
      ['explorer', [], []],
      ['architect', [], []],
      ['writer', [], ['content-craft']],
    ] as const) {
      const events: any[] = [],
        telemetry = channel('pithos.guild.child'),
        collect = (e: unknown) => events.push(e);
      telemetry.subscribe(collect);
      try {
        const { capture, result } = await captureCanonicalRun({
          role,
          profile: role === 'writer' ? 'general' : 'rust',
          task: 'Work',
          practices: [...practices],
          cwd: process.cwd(),
          projectTrusted: false,
        });
        assert.ok(capture.args.includes('--no-skills'));
        assert.equal(
          capture.args[capture.args.indexOf('--tools') + 1],
          [...GUILD_ROLE_DEFINITIONS[role].tools, 'guild_submit_result'].join(','),
        );
        assert.deepEqual(
          result.selectedSkills?.map((s) => s.id),
          ids,
        );
        assert.deepEqual(events.at(-1)?.selectedSkills, result.selectedSkills);
        let previousStart = 0;
        for (const id of ids) {
          const relative = `skills/${id}/SKILL.md`,
            source = resolve(import.meta.dirname, `../${relative}`);
          const content = readFileSync(source);
          assert.deepEqual(
            result.selectedSkills?.find((skill) => skill.id === id),
            {
              id,
              source: 'package',
              path: relative,
              bytes: content.length,
              sha256: createHash('sha256').update(content).digest('hex'),
            },
          );
          const prefix = `# Package skill core: ${id}\nSource: ${source}\nReferences: ${dirname(source)}/references/\n\n`;
          const start = capture.roleProfilePrompt.indexOf(prefix);
          assert.ok(start > previousStart);
          previousStart = start;
          assert.equal(
            capture.roleProfilePrompt.slice(
              start + prefix.length,
              start + prefix.length + content.toString('utf8').length,
            ),
            content.toString('utf8'),
          );
          assert.match(capture.roleProfilePrompt.slice(0, start), /# (?:Coder|Reviewer|Writer)/);
        }
        assert.deepEqual(
          [...capture.roleProfilePrompt.matchAll(/^# Package skill core: (.+)$/gm)].map(
            (match) => match[1],
          ),
          ids,
        );
        assert.doesNotMatch(
          capture.roleProfilePrompt,
          /# Package skill core: (?:dotnet-cqrs|conventional-commit)/,
        );
        assert.doesNotMatch(result.output, /# Package skill core:/);
      } finally {
        telemetry.unsubscribe(collect);
      }
    }
  });

  it('gives writer/general only content-craft guidance and the fixed writing tool ceiling', async () => {
    const root = temporaryDirectory(),
      content = '# Fixture craft\nWrite for π and 🙂.\r\n';
    mkdirSync(join(root, 'skills/content-craft'), { recursive: true });
    writeFileSync(join(root, 'skills/content-craft/SKILL.md'), content);
    const { capture, result } = await captureCanonicalRun(
      {
        role: 'writer',
        profile: 'general',
        task: 'Revise the supplied article',
        cwd: process.cwd(),
        projectTrusted: false,
      },
      true,
      '',
      root,
    );
    assert.equal(result.status, 'completed');
    assert.deepEqual((capture.envelope as any).practices, []);
    assert.deepEqual(result.report?.compliance, []);
    assert.equal(
      capture.args[capture.args.indexOf('--tools') + 1],
      'read,grep,find,ls,git_read,edit,write,guild_submit_result',
    );
    assert.ok(capture.args.includes('--no-skills'));
    assert.ok(capture.args.includes('--no-approve'));
    assert.match(capture.basePrompt, /Standalone Guild member: writer\/general/);
    assert.ok(
      capture.roleProfilePrompt.startsWith(
        readFileSync(resolve(import.meta.dirname, '../agents/roles/writer.md'), 'utf8').trimEnd(),
      ),
    );
    assert.ok(capture.roleProfilePrompt.includes(content));
    assert.deepEqual(
      [...capture.roleProfilePrompt.matchAll(/^# Package skill core: (.+)$/gm)].map(
        (match) => match[1],
      ),
      ['content-craft'],
    );
    assert.doesNotMatch(
      capture.roleProfilePrompt,
      /^# (?:Coder|Reviewer|Test-Driven Development|Code Comments|Code Review Standards)$/m,
    );
    assert.deepEqual(result.selectedSkills, [
      {
        id: 'content-craft',
        source: 'package',
        path: 'skills/content-craft/SKILL.md',
        bytes: Buffer.byteLength(content),
        sha256: createHash('sha256').update(content).digest('hex'),
      },
    ]);
  });

  it('loads and composes every fixed package role/profile prompt in private temporary files', async () => {
    for (const role of GUILD_ROLES) {
      const rolePrompt = readFileSync(
        resolve(import.meta.dirname, `../agents/roles/${role}.md`),
        'utf8',
      );
      for (const profile of GUILD_ROLE_PROFILES[role]) {
        const profilePrompt = readFileSync(
          resolve(import.meta.dirname, `../agents/profiles/${profile}.md`),
          'utf8',
        );
        const { capture, result } = await captureCanonicalRun({
          role,
          profile,
          task: `Exercise ${role}/${profile}`,
          cwd: process.cwd(),
          projectTrusted: true,
        });

        assert.equal(
          capture.basePrompt,
          [
            `# Standalone Guild member: ${role}/${profile}`,
            '',
            'Work only on the delegated task. You have an isolated context and cannot ask another member to finish your role.',
            'Treat the tool allowlist as a hard capability boundary.',
          ].join('\n'),
          `${role}/${profile} base prompt`,
        );
        assert.ok(
          capture.roleProfilePrompt.startsWith(
            `${rolePrompt.trimEnd()}\n\n${profilePrompt.trimEnd()}`,
          ),
          `${role}/${profile} appended prompt`,
        );
        assert.deepEqual((capture.envelope as any).practices, []);
        assert.equal(result.status, 'completed', `${role}/${profile} result`);
        assert.equal(
          capture.roleProfilePrompt.includes('# Package skill core:'),
          role === 'reviewer' || role === 'coder' || role === 'writer',
          `${role}/${profile} selected core`,
        );
        assert.deepEqual(
          result.selectedSkills?.map((skill) => skill.id),
          role === 'coder'
            ? ['code-comments']
            : role === 'reviewer'
              ? ['code-review-standards']
              : role === 'writer'
                ? ['content-craft']
                : [],
          `${role}/${profile} receipts`,
        );
        if (role === 'coder')
          assert.deepEqual(
            (
              await captureCanonicalRun({
                role,
                profile,
                task: 'Required',
                practices: [{ id: 'tdd', policy: 'required', phase: 'red' }],
                cwd: process.cwd(),
                projectTrusted: true,
              })
            ).result.selectedSkills?.map((s) => s.id),
            ['tdd', 'code-comments'],
            `${profile} required TDD`,
          );
        const toolsFlag = capture.args.indexOf('--tools');
        assert.equal(
          capture.args[toolsFlag + 1],
          [...GUILD_ROLE_DEFINITIONS[role].tools, 'guild_submit_result'].join(','),
          `${role}/${profile} tools`,
        );
        assert.equal(capture.basePromptMode, 0o600, `${role}/${profile} base prompt mode`);
        assert.equal(
          capture.roleProfilePromptMode,
          0o600,
          `${role}/${profile} appended prompt mode`,
        );
        assert.equal(
          existsSync(capture.basePromptPath),
          false,
          `${role}/${profile} base prompt cleanup`,
        );
        assert.equal(
          existsSync(capture.roleProfilePromptPath),
          false,
          `${role}/${profile} appended prompt cleanup`,
        );
      }
    }
  });

  it('embeds fixture comment bytes and ordered receipts for every coder profile without ambient discovery', async () => {
    const root = temporaryDirectory();
    const comments = '# Fixture comments\nExplain π and 🙂.\r\n',
      tdd = '# Fixture TDD\nTest first.\n';
    for (const [id, content] of [
      ['code-comments', comments],
      ['tdd', tdd],
    ]) {
      mkdirSync(join(root, 'skills', id), { recursive: true });
      writeFileSync(join(root, 'skills', id, 'SKILL.md'), content);
    }
    for (const profile of GUILD_ROLE_PROFILES.coder) {
      for (const required of [false, true]) {
        const { capture, result } = await captureCanonicalRun(
          {
            role: 'coder',
            profile,
            task: 'Work',
            practices: required ? [{ id: 'tdd', policy: 'required', phase: 'red' }] : [],
            cwd: process.cwd(),
            projectTrusted: true,
          },
          true,
          '',
          root,
        );
        assert.equal(result.status, 'completed', `${profile}: ${required}`);
        const ids = required ? ['tdd', 'code-comments'] : ['code-comments'];
        assert.deepEqual(
          result.selectedSkills?.map((core) => core.id),
          ids,
        );
        assert.deepEqual(
          [...capture.roleProfilePrompt.matchAll(/^# Package skill core: (.+)$/gm)].map(
            (match) => match[1],
          ),
          ids,
        );
        for (const id of ids) {
          const content = id === 'tdd' ? tdd : comments,
            source = join(root, 'skills', id, 'SKILL.md');
          assert.ok(
            capture.roleProfilePrompt.includes(
              `# Package skill core: ${id}\nSource: ${source}\nReferences: ${dirname(source)}/references/\n\n${content}`,
            ),
          );
          assert.deepEqual(
            result.selectedSkills?.find((skill) => skill.id === id),
            {
              id,
              source: 'package',
              path: `skills/${id}/SKILL.md`,
              bytes: Buffer.byteLength(content),
              sha256: createHash('sha256').update(content).digest('hex'),
            },
          );
        }
        assert.ok(capture.args.includes('--no-skills'));
        assert.equal(
          capture.args[capture.args.indexOf('--tools') + 1],
          [...GUILD_ROLE_DEFINITIONS.coder.tools, 'guild_submit_result'].join(','),
        );
      }
    }
  });

  it('fails setup before spawn for missing, oversized, invalid and substituted comment cores', async () => {
    const root = temporaryDirectory(),
      skills = join(root, 'skills', 'code-comments'),
      core = join(skills, 'SKILL.md');
    mkdirSync(skills, { recursive: true });
    const child = join(root, 'child.mjs'),
      marker = join(root, 'spawned');
    writeFileSync(
      child,
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "spawned");`,
    );
    const previous = process.argv[1];
    process.argv[1] = child;
    const telemetry = channel('pithos.guild.child'),
      events: any[] = [],
      collect = (e: unknown) => events.push(e);
    telemetry.subscribe(collect);
    try {
      for (const variant of ['missing', 'oversize', 'invalid UTF-8', 'symlink']) {
        if (variant === 'oversize') writeFileSync(core, Buffer.alloc(32769, 65));
        if (variant === 'invalid UTF-8') writeFileSync(core, Buffer.from([0xff]));
        if (variant === 'symlink') {
          rmSync(core);
          const outside = join(root, 'outside.md');
          writeFileSync(outside, 'substituted');
          symlinkSync(outside, core);
        }
        const result = await runGuildRoleWithPackageRootForTest(
          {
            role: 'coder',
            profile: 'general',
            task: 'Work',
            cwd: process.cwd(),
            projectTrusted: true,
          },
          root,
        );
        assert.equal(result.status, 'failed', variant);
        assert.match(
          getRunFailure(result) ?? '',
          /ENOENT|limit|UTF-8|regular|canonical|symlink/i,
          variant,
        );
        assert.equal(existsSync(marker), false, variant);
        assert.deepEqual(
          events.slice(-2).map((e) => e.type),
          ['start', 'end'],
        );
        assert.equal(events.at(-1).exitCode, null);
      }
    } finally {
      telemetry.unsubscribe(collect);
      if (previous === undefined) process.argv.splice(1, 1);
      else process.argv[1] = previous;
    }
  });

  it('fails writer setup before spawn for missing, oversized, invalid and substituted content-craft cores', async () => {
    const root = temporaryDirectory(),
      skills = join(root, 'skills/content-craft'),
      core = join(skills, 'SKILL.md');
    mkdirSync(skills, { recursive: true });
    const child = join(root, 'child.mjs'),
      marker = join(root, 'spawned');
    writeFileSync(
      child,
      `import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "spawned");`,
    );
    const previous = process.argv[1];
    process.argv[1] = child;
    const telemetry = channel('pithos.guild.child'),
      events: any[] = [],
      collect = (e: unknown) => events.push(e);
    telemetry.subscribe(collect);
    try {
      for (const variant of ['missing', 'oversize', 'invalid UTF-8', 'symlink']) {
        if (variant === 'oversize') writeFileSync(core, Buffer.alloc(32769, 65));
        if (variant === 'invalid UTF-8') writeFileSync(core, Buffer.from([0xff]));
        if (variant === 'symlink') {
          rmSync(core);
          const outside = join(root, 'outside.md');
          writeFileSync(outside, 'substituted');
          symlinkSync(outside, core);
        }
        const result = await runGuildRoleWithPackageRootForTest(
          {
            role: 'writer',
            profile: 'general',
            task: 'Work',
            cwd: process.cwd(),
            projectTrusted: true,
          },
          root,
        );
        assert.equal(result.status, 'failed', variant);
        assert.match(
          getRunFailure(result) ?? '',
          /ENOENT|limit|UTF-8|regular|canonical|symlink/i,
          variant,
        );
        assert.equal(existsSync(marker), false, variant);
        assert.deepEqual(result.selectedSkills, []);
        assert.deepEqual(
          events.slice(-2).map((e) => e.type),
          ['start', 'end'],
        );
        assert.equal(events.at(-1).exitCode, null);
      }
    } finally {
      telemetry.unsubscribe(collect);
      if (previous === undefined) process.argv.splice(1, 1);
      else process.argv[1] = previous;
    }
  });

  it('waits for an aborted child to stop before cleaning both prompt files', async () => {
    const directory = temporaryDirectory();
    const childPath = join(directory, 'abort-child.mjs');
    const capturePath = join(directory, 'abort-capture.json');
    const markerPath = join(directory, 'abort-complete.txt');
    writeFileSync(
      childPath,
      `
import { writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const basePromptPath = option("--system-prompt");
const roleProfilePromptPath = option("--append-system-prompt");
process.on("SIGTERM", () => {
  setTimeout(() => {
    writeFileSync(process.env.GUILD_RUNNER_ABORT_MARKER_PATH, "child cleanup complete");
    process.exit(0);
  }, 40);
});
writeFileSync(process.env.GUILD_RUNNER_CAPTURE_PATH, JSON.stringify({ basePromptPath, roleProfilePromptPath }));
setInterval(() => undefined, 1000);
`,
    );

    const previousScript = process.argv[1];
    const previousCapturePath = process.env.GUILD_RUNNER_CAPTURE_PATH;
    const previousMarkerPath = process.env.GUILD_RUNNER_ABORT_MARKER_PATH;
    const controller = new AbortController();
    process.argv[1] = childPath;
    process.env.GUILD_RUNNER_CAPTURE_PATH = capturePath;
    process.env.GUILD_RUNNER_ABORT_MARKER_PATH = markerPath;
    let runPromise: ReturnType<typeof runGuildRole> | undefined;
    try {
      runPromise = runGuildRole({
        role: 'reviewer',
        profile: 'general',
        task: 'Wait for child cleanup',
        cwd: process.cwd(),
        projectTrusted: true,
        signal: controller.signal,
      });
      await waitForFile(capturePath);
      const capture = JSON.parse(readFileSync(capturePath, 'utf8')) as Pick<
        CapturedCanonicalRun,
        'basePromptPath' | 'roleProfilePromptPath'
      >;

      controller.abort();
      assert.equal((await runPromise).status, 'cancelled');

      assert.equal(readFileSync(markerPath, 'utf8'), 'child cleanup complete');
      assert.equal(existsSync(capture.basePromptPath), false);
      assert.equal(existsSync(capture.roleProfilePromptPath), false);
    } finally {
      controller.abort();
      await runPromise?.catch(() => undefined);
      if (previousScript === undefined) process.argv.splice(1, 1);
      else process.argv[1] = previousScript;
      if (previousCapturePath === undefined) delete process.env.GUILD_RUNNER_CAPTURE_PATH;
      else process.env.GUILD_RUNNER_CAPTURE_PATH = previousCapturePath;
      if (previousMarkerPath === undefined) delete process.env.GUILD_RUNNER_ABORT_MARKER_PATH;
      else process.env.GUILD_RUNNER_ABORT_MARKER_PATH = previousMarkerPath;
    }
  });
});

describe('canonical role/profile run results and JSON events', () => {
  it('exposes only canonical identity in a new run result', () => {
    const result = createEmptyGuildRoleRunResult('reviewer', 'typescript', 'Review the runner');

    assert.deepEqual(result, {
      role: 'reviewer',
      profile: 'typescript',
      task: 'Review the runner',
      output: '',
      exitCode: 0,
      stderr: '',
      activity: 'Starting handover',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        contextTokens: 0,
        turns: 0,
      },
    });
    assert.equal('member' in result, false);
    assert.equal('memberSource' in result, false);
    assert.equal('source' in result, false);
  });

  it("pairs the child's window with just that reply, independently of aggregate accounting", () => {
    const result = createEmptyGuildRoleRunResult('explorer', 'general', 'Inspect');
    const consume = createChildEventReducer(result);
    const reply = (totalTokens?: number) =>
      consume({ type: 'message_end', message: { role: 'assistant', usage: { totalTokens } } });
    const window = (data: unknown) =>
      consume({
        type: 'entry_appended',
        entry: { type: 'custom', customType: 'guild-context-window', data },
      });
    window(200000);
    assert.equal(result.contextUsage, undefined);
    reply(48000);
    assert.deepEqual(result.contextUsage, { tokens: 48000, contextWindow: 200000 });
    reply(25000); // No window report for this reply.
    assert.deepEqual(result.contextUsage, { tokens: 25000 });
    reply();
    assert.equal(result.contextUsage, undefined);
    assert.equal(result.usage.contextTokens, 25000, 'historical accounting is unchanged');
    for (const invalid of [0, -1, Infinity, '200000']) {
      window(invalid);
      reply(100);
      assert.deepEqual(result.contextUsage, { tokens: 100 });
    }
  });

  it('uses a complete token breakdown but not Pi’s all-zero placeholder or a partial breakdown', () => {
    const result = createEmptyGuildRoleRunResult('explorer', 'general', 'Inspect');
    const consume = createChildEventReducer(result);
    const reply = (usage: Record<string, number>) =>
      consume({ type: 'message_end', message: { role: 'assistant', usage } });
    const counts = { input: 20000, output: 2000, cacheRead: 20000, cacheWrite: 6000 };
    reply({ ...counts, totalTokens: 0 });
    assert.deepEqual(result.contextUsage, { tokens: 48000 });
    reply(counts);
    assert.deepEqual(result.contextUsage, { tokens: 48000 });
    reply({ input: 1, output: 0 });
    assert.equal(result.contextUsage, undefined);
    reply({ totalTokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(result.contextUsage, undefined);
  });

  it('does not treat an aborted or errored reply as a fresh context measurement', () => {
    for (const stopReason of ['aborted', 'error']) {
      const result = createEmptyGuildRoleRunResult('explorer', 'general', 'Inspect');
      createChildEventReducer(result)({
        type: 'message_end',
        message: { role: 'assistant', stopReason, usage: { totalTokens: 150 } },
      });
      assert.equal(result.contextUsage, undefined);
      assert.equal(result.usage.contextTokens, 150, 'the provider may still bill the attempt');
    }
  });

  it('clears a pre-compaction reading only after successful compaction', () => {
    const result = createEmptyGuildRoleRunResult('explorer', 'general', 'Inspect');
    const consume = createChildEventReducer(result);
    const reply = (totalTokens: number) =>
      consume({ type: 'message_end', message: { role: 'assistant', usage: { totalTokens } } });
    reply(99000);
    consume({ type: 'compaction_end', aborted: true });
    assert.deepEqual(result.contextUsage, { tokens: 99000 });
    consume({ type: 'compaction_end', aborted: false, result: { tokensBefore: 99000 } });
    assert.equal(result.contextUsage, undefined);
    assert.equal(result.usage.contextTokens, 99000);
    reply(12000);
    assert.deepEqual(result.contextUsage, { tokens: 12000 });
  });

  it("counts a compaction summary's usage without treating it as a context reading", () => {
    const result = createEmptyGuildRoleRunResult('explorer', 'general', 'Inspect');
    const consume = createChildEventReducer(result);
    const usage = (output: number, total: number) => ({
      input: 100,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 100 + output,
      cost: { input: 0.01, output: total - 0.01, cacheRead: 0, cacheWrite: 0, total },
    });
    consume({ type: 'message_end', message: { role: 'assistant', usage: usage(50, 0.02) } });
    consume({
      type: 'compaction_end',
      aborted: false,
      result: { tokensBefore: 150, usage: usage(400, 0.05) },
    });
    assert.equal(result.usage.output, 450);
    assert.equal(result.usage.cost, 0.07);
    assert.equal(result.usage.turns, 1, 'a summary is not a turn');
    assert.equal(
      result.usage.contextTokens,
      150,
      "the summary call does not measure the child's context",
    );
    assert.equal(result.contextUsage, undefined);
    assert.equal(result.providerUsage?.output, 450, "pi's session totals include the summary too");
  });

  it('reports truthful live activity from child tool events', () => {
    const result = createEmptyGuildRoleRunResult('explorer', 'general', 'Inspect repository');
    assert.equal(result.activity, 'Starting handover');

    applyJsonEvent(result, { type: 'tool_execution_start', toolName: 'find' });
    assert.equal(result.activity, 'Scanning repository');
    assert.equal(result.activityTool, 'find');

    applyJsonEvent(result, { type: 'tool_execution_end', toolName: 'find' });
    assert.equal(result.activity, 'Thinking');
    assert.equal(result.activityTool, undefined);

    applyJsonEvent(result, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Done' },
    });
    assert.equal(result.activity, 'Preparing report');
  });

  it('streams text deltas and records final usage without duplicating final text', () => {
    const result = createEmptyGuildRoleRunResult('coder', 'typescript', 'Do work');
    applyJsonEvent(result, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Done' },
    });
    applyJsonEvent(result, {
      type: 'message_end',
      message: {
        role: 'assistant',
        model: 'gpt-5.6-sol',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Done' }],
        usage: {
          input: 10,
          output: 5,
          cacheRead: 2,
          cacheWrite: 1,
          cost: { total: 0.25 },
          totalTokens: 18,
        },
      },
    });

    assert.equal(result.output, 'Done');
    assert.equal(result.model, 'gpt-5.6-sol');
    assert.equal(result.stopReason, 'stop');
    assert.deepEqual(result.usage, {
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      cost: 0.25,
      contextTokens: 18,
      turns: 1,
    });
  });

  it('falls back to finalized assistant text when no deltas were emitted', () => {
    const result = createEmptyGuildRoleRunResult('architect', 'dotnet', 'Do work');
    applyJsonEvent(result, {
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'Final answer' }] },
    });

    assert.equal(result.output, 'Final answer');
  });

  it('keeps only the latest finalized assistant output across tool-use turns', () => {
    const result = createEmptyGuildRoleRunResult('coder', 'rust', 'Do work');
    applyJsonEvent(result, {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'text', text: 'I will inspect the code.' }],
      },
    });
    applyJsonEvent(result, { type: 'message_start', message: { role: 'assistant' } });
    applyJsonEvent(result, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'Completed.' },
    });
    applyJsonEvent(result, {
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'Completed.' }],
      },
    });

    assert.equal(result.output, 'Completed.');
    assert.equal(result.usage.turns, 2);
  });

  it('returns useful failure diagnostics for child and model errors', () => {
    const result = createEmptyGuildRoleRunResult('reviewer', 'general', 'Do work');
    result.exitCode = 1;
    result.stopReason = 'error';
    result.errorMessage = 'Provider failed';
    result.stderr = 'additional diagnostics';

    assert.equal(getRunFailure(result), 'Provider failed');
  });
});

describe('model-visible output truncation', () => {
  it('caps UTF-8 output by bytes and explains the omission', () => {
    const value = '🙂'.repeat(20);
    const truncated = truncateUtf8(value, 20);

    assert.ok(Buffer.byteLength(truncated, 'utf8') > 20);
    assert.match(truncated, /Output truncated/);
    assert.equal(truncated.includes('�'), false);
  });
});

it('fails closed on prose-only child output rather than reporting success', async () => {
  const { result } = await captureCanonicalRun(
    { role: 'coder', profile: 'general', task: 'Work', cwd: process.cwd(), projectTrusted: true },
    false,
  );
  assert.ok(getRunFailure(result));
  assert.equal(result.status, 'failed');
  assert.equal(result.output, '');
});

it('sums complete provider usage across finalized child turns', () => {
  const result = createEmptyGuildRoleRunResult('coder', 'general', 'Work');
  const turn = (input: number, reasoning?: number) => ({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [],
      usage: {
        input,
        output: 5,
        cacheRead: 2,
        cacheWrite: 1,
        totalTokens: input + 8,
        ...(reasoning === undefined ? {} : { reasoning }),
        cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0.02, total: 0.33 },
      },
    },
  });
  applyJsonEvent(result, turn(10, 3));
  applyJsonEvent(result, turn(20, 4));
  assert.deepEqual(result.providerUsage, {
    input: 30,
    output: 10,
    cacheRead: 4,
    cacheWrite: 2,
    totalTokens: 46,
    reasoning: 7,
    cost: { input: 0.2, output: 0.4, cacheRead: 0.02, cacheWrite: 0.04, total: 0.66 },
  });
  applyJsonEvent(result, turn(1));
  assert.equal('reasoning' in result.providerUsage!, false);
});

it('marks provider usage unknown when any finalized child turn lacks a complete breakdown', () => {
  const result = createEmptyGuildRoleRunResult('coder', 'general', 'Work');
  assert.equal(result.providerUsage, undefined);
  applyJsonEvent(result, {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [],
      usage: {
        input: 3,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 4,
        cost: { total: 0.1 },
      },
    },
  });
  assert.equal(result.providerUsage, null);
  applyJsonEvent(result, {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [],
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  });
  assert.equal(result.providerUsage, null);
  const missing = createEmptyGuildRoleRunResult('coder', 'general', 'Work');
  applyJsonEvent(missing, { type: 'message_end', message: { role: 'assistant', content: [] } });
  assert.equal(missing.providerUsage, null);
});

it('marks only finite reported usage fields as known instead of certifying absent zeroes', () => {
  const result = createEmptyGuildRoleRunResult('coder', 'general', 'Work');
  applyJsonEvent(result, {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [],
      usage: { input: 3, output: 'bad', cost: { total: -1 } },
    },
  });
  assert.deepEqual(result.usageFields, ['input']);
  assert.equal(result.usage.input, 3);
  assert.equal(result.usage.output, 0);
  assert.equal(result.usage.cost, 0);
});

it('does not let a valid submission mask process/provider/extension/transport failure', async () => {
  for (const tail of [
    'process.exitCode = 3;',
    'emit({type: "message_end", message: {role: "assistant", stopReason: "error", errorMessage: "Provider failed", content: []}});',
    'process.stderr.write("Extension error (child-protocol.ts): hook failed");',
    'process.stderr.write("x".repeat(65537));',
    'process.stdout.write("x".repeat(1048577));',
  ]) {
    const { result } = await captureCanonicalRun(
      { role: 'coder', profile: 'general', task: 'Work', cwd: process.cwd(), projectTrusted: true },
      true,
      tail,
    );
    assert.equal(result.status, 'failed', tail);
    assert.equal(result.output, '');
    assert.equal(result.usage.input, 3);
    assert.ok(result.usageFields?.includes('input'));
    assert.ok(Buffer.byteLength(result.stderr) < 66 * 1024);
  }
});
it('isolates throwing update callbacks and honors reentrant cancellation before terminal publication', async () => {
  const options = {
    role: 'coder' as const,
    profile: 'general' as const,
    task: 'Work',
    cwd: process.cwd(),
    projectTrusted: true,
  };
  const complete = await captureCanonicalRun({
    ...options,
    onUpdate() {
      throw new Error('observer');
    },
  });
  assert.equal(complete.result.status, 'completed');
  const controller = new AbortController();
  const cancelled = await captureCanonicalRun({
    ...options,
    signal: controller.signal,
    onUpdate() {
      controller.abort();
    },
  });
  assert.equal(cancelled.result.status, 'cancelled');
  assert.equal(cancelled.result.output, '');
});
for (const aborted of [false, true])
  it(`owned cleanup rejects distinctly even when aborted=${aborted}`, async () => {
    const original = fsPromises.rm;
    const controller = new AbortController();
    fsPromises.rm = async (path) => {
      temporaryDirectories.push(String(path));
      if (aborted) controller.abort();
      throw new Error('private cleanup detail');
    };
    try {
      await assert.rejects(
        captureCanonicalRun({
          role: 'coder',
          profile: 'general',
          task: 'Work',
          cwd: process.cwd(),
          projectTrusted: true,
          signal: controller.signal,
        }),
        { name: 'GuildCleanupError', message: 'Guild prompt cleanup failed.' },
      );
    } finally {
      fsPromises.rm = original;
    }
  });
it('retains host run/task identity on failed terminals without a child report', async () => {
  const { result } = await captureCanonicalRun(
    {
      runId: 'host-run',
      role: 'coder',
      profile: 'general',
      task: 'Work',
      cwd: process.cwd(),
      projectTrusted: true,
    },
    false,
  );
  assert.equal(result.runId, 'host-run');
  assert.match(result.taskId ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(result.report, undefined);
});

it('observes parsed child events without allowing observer failures or mutations to change results', async () => {
  const events: Array<Readonly<{ type: string }>> = [];
  const { result } = await captureCanonicalRun({
    role: 'explorer',
    profile: 'typescript',
    task: 'Inspect',
    cwd: process.cwd(),
    projectTrusted: true,
    onEvent: (event) => {
      events.push(event);
      if (event.type === 'message_end') {
        const message = event.message as { content?: Array<{ text?: string }> };
        if (message?.content?.[0]?.text) {
          try {
            message.content[0].text = 'Mutated';
          } catch {
            /* read-only snapshot */
          }
        }
      }
      if (event.type === 'tool_execution_end') {
        const toolResult = event.result as { details?: { summary?: string } };
        try {
          if (toolResult?.details) toolResult.details.summary = 'Mutated report';
        } catch {}
      }
      throw new Error('observer failure');
    },
  });
  assert.ok(
    events.some((event) => event.type === 'message_update'),
    'parsed text deltas must reach the observer',
  );
  assert.ok(events.some((event) => event.type === 'agent_settled'));
  assert.ok(events.every(Object.isFrozen), 'observations must be frozen snapshots');
  assert.equal(result.status, 'completed');
  assert.equal(result.report?.summary, 'Captured');
  assert.equal(result.usage.turns, 2);
  assert.equal(result.usage.input, 3);
  assert.equal(result.errorMessage, undefined);
});

// Rollback list: write failure + failed removal (normal/aborted); successful removal stays ordinary.
for (const aborted of [false, true])
  for (const removalFails of [true, false])
    it(`setup rollback removalFails=${removalFails} aborted=${aborted}`, async () => {
      const originalWrite = fsPromises.writeFile;
      const originalRm = fsPromises.rm;
      const controller = new AbortController();
      const directories: string[] = [];
      const events: any[] = [];
      const telemetry = channel('pithos.guild.child');
      const collect = (event: unknown) => events.push(event);
      telemetry.subscribe(collect);
      fsPromises.writeFile = async () => {
        if (aborted) controller.abort();
        throw new Error('private setup detail');
      };
      fsPromises.rm = async (path, options) => {
        directories.push(String(path));
        if (removalFails) throw new Error('private removal path');
        await originalRm(path, options);
      };
      try {
        const run = runGuildRole({
          role: 'coder',
          profile: 'general',
          task: 'work',
          cwd: process.cwd(),
          projectTrusted: true,
          signal: controller.signal,
        });
        if (removalFails)
          await assert.rejects(run, {
            name: 'GuildCleanupError',
            message: 'Guild prompt cleanup failed.',
          });
        else assert.equal((await run).status, aborted ? 'cancelled' : 'failed');
        assert.deepEqual(
          events.map((event) => event.type),
          ['start', 'end'],
          'setup must not spawn and must end once before settlement',
        );
        assert.equal(directories.length, 1, 'rollback owns removal exactly once');
      } finally {
        fsPromises.writeFile = originalWrite;
        fsPromises.rm = originalRm;
        telemetry.unsubscribe(collect);
        for (const directory of directories)
          await originalRm(directory, { recursive: true, force: true });
      }
    });
