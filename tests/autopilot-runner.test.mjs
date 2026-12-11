import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRunnerArgs, resolveAgent, resolveReadyAgent, agentCommand, assertBrowserReady, browserCliFailure, safeJobId, runOwnerFor, useRussianSources, useBroadFunnelDiscovery, acquireRunLock, runConfiguredDiscovery, workerPrompt, workerEnvironment, detectBlockingChallenge, assertWorkerBrowserReady, isWorkerInfrastructureFailure } from '../autopilot-runner.mjs';

test('runner defaults to real autonomous mode and accepts bounded options', () => {
  assert.equal(parseRunnerArgs([]).dryRun, false);
  assert.equal(parseRunnerArgs([]).maxJobs, 5);
  assert.equal(parseRunnerArgs([]).noScan, true);
  assert.equal(parseRunnerArgs([]).scanOnEmpty, true);
  assert.equal(parseRunnerArgs(['--no-scan']).scanOnEmpty, false);
  assert.equal(parseRunnerArgs(['--no-scan-on-empty']).scanOnEmpty, false);
  assert.equal(parseRunnerArgs(['--scan']).noScan, false);
  assert.equal(parseRunnerArgs(['--agent','codex','--max-jobs','3','--timeout-minutes','12']).maxJobs, 3);
  assert.throws(() => parseRunnerArgs(['--no-scan', '--refresh-registry']), /conflicts/);
  assert.throws(() => parseRunnerArgs(['--max-jobs','0']), /positive/);
  for (const value of ['Infinity', '1e309', '9007199254740992']) {
    assert.throws(() => parseRunnerArgs(['--max-jobs', value]), /positive integer/);
  }
  assert.throws(() => parseRunnerArgs(['--no-scan', '--scan-on-empty']), /conflicts/);
  assert.throws(() => parseRunnerArgs(['--scan-on-empty', '--no-scan']), /conflicts/);
  assert.throws(() => parseRunnerArgs(['--no-scan', '--scan']), /conflicts/);
  assert.throws(() => parseRunnerArgs(['--scan', '--no-scan']), /conflicts/);
  assert.equal(parseRunnerArgs(['--target-applied','30','--max-jobs','120']).targetApplied, 30);
  assert.throws(() => parseRunnerArgs(['--target-applied','0']), /positive/);
  assert.throws(() => parseRunnerArgs(['--agent','fake']), /unsupported/);
});
test('agent detection and invocation are deterministic, without shell interpolation', () => {
  assert.equal(resolveAgent('auto', name => name === 'opencode'), 'opencode');
  assert.throws(() => resolveAgent('auto', () => false), /No coding-agent/);
  const [command, args] = agentCommand('opencode', 'a quote " and ; shell');
  assert.equal(command, 'opencode');
  assert.equal(args.at(-1), 'a quote " and ; shell');
});
test('auto mode falls back from an installed but unauthorized CLI', async () => {
  const attempted = [];
  const selected = await resolveReadyAgent('auto', {
    exists: () => true,
    probe: async name => {
      attempted.push(name);
      return {ok: name === 'codex', output: name === 'codex' ? 'READY\n' : 'not authenticated'};
    },
  });
  assert.equal(selected, 'codex');
  assert.deepEqual(attempted, ['claude', 'codex']);
  await assert.rejects(
    resolveReadyAgent('claude', {exists: () => true, probe: async () => ({ok:false,output:''})}),
    /No authenticated/,
  );
});

test('each campaign uses a fresh claim owner although the browser profile is persistent', () => {
  assert.notEqual(runOwnerFor('aaaaaaaa-1111', 'candidate-direction'), runOwnerFor('bbbbbbbb-2222', 'candidate-direction'));
  assert.match(runOwnerFor('aaaaaaaa-1111', 'candidate-direction'), /^candidate-direction-/);
  assert.throws(() => runOwnerFor('!', 'worker'), /invalid runId/);
});

test('automatic discovery runs once, uses configured sources and bounded timeouts', () => {
  const steps = [];
  const step = (file, args, env = {}) => steps.push({ file, args, env });
  runConfiguredDiscovery({ refresh: false }, {
    bounded: true, profile: { location: { country: 'Россия' } },
    titleFilter: {}, regionalOverride: '', step,
  });
  assert.deepEqual(steps.map(x => x.file), [
    'autopilot-scan.mjs', 'source-registry.mjs', 'autopilot-scan.mjs',
  ]);
  assert.ok(steps.every(x => x.env.AUTOPILOT_SCAN_TIMEOUT_MS === '180000'));
  assert.ok(steps.every(x => !x.args.includes('--ats-full') && !x.args.includes('--wide')));
  assert.ok(steps.some(x => x.file === 'source-registry.mjs' && x.args.includes('export')));
});

test('discovery does not inject a regional market for unrelated profiles', () => {
  const steps = [];
  runConfiguredDiscovery({}, {
    bounded: true, profile: { location: { country: 'Germany' } },
    titleFilter: {}, regionalOverride: '', step: (file, args) => steps.push([file, args]),
  });
  assert.deepEqual(steps, [['autopilot-scan.mjs', []]]);
});

test('wide frontend funnel uses the upstream scan adapter without global role restrictions', () => {
  const frontend = { autopilot: { role_family: 'frontend' }, location: { country: 'Germany' } };
  assert.equal(useBroadFunnelDiscovery(frontend), true);
  assert.equal(useBroadFunnelDiscovery({ autopilot: { role_family: 'general' } }), false);
  assert.equal(useBroadFunnelDiscovery({ autopilot: { role_family: 'frontend', wide_funnel: false } }), false);

  const steps = [];
  runConfiguredDiscovery({}, {
    bounded: true, profile: frontend, regionalOverride: '',
    step: (file, args, env) => steps.push({ file, args, env }),
  });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].file, 'autopilot-scan.mjs');
  assert.deepEqual(steps[0].args, ['--wide']);
  assert.equal(steps[0].env.AUTOPILOT_SCAN_TIMEOUT_MS, '180000');
});

test('regional adapters follow candidate configuration rather than all profiles', () => {
  assert.equal(useRussianSources({ location: { country: 'Россия' } }, ''), true);
  assert.equal(useRussianSources({ autopilot: { strict_market: 'Russia' } }, ''), true);
  assert.equal(useRussianSources({ location: { country: 'Germany' } }, ''), false);
  assert.equal(useRussianSources({ location: { country: 'Россия' } }, 'off'), false);
  assert.equal(useRussianSources({ location: { country: 'Germany' } }, 'RU'), true);
});

test('worldwide frontend discovery does not infer a Russian source mandate from residence', () => {
  const original = process.env.AUTOPILOT_REGIONAL;
  delete process.env.AUTOPILOT_REGIONAL;
  try {
    const selected = {
      location: { country: 'Russia' },
      autopilot: { role_family: 'frontend' },
    };
    assert.equal(useRussianSources(selected, '', { positive: ['React'] }), false);
    assert.equal(useRussianSources(selected, 'RU', { positive: ['React'] }), true);
    assert.equal(useRussianSources(selected, 'off', { positive: ['React'] }), false);
    assert.equal(useRussianSources({
      location: { country: 'Russia' },
      autopilot: { role_family: 'frontend', strict_market: 'Russia' },
    }, '', { positive: ['React'] }), true);

    const steps = [];
    runConfiguredDiscovery({}, {
      bounded: true, profile: selected, regionalOverride: '',
      step: (file, args) => steps.push([file, args]),
    });
    assert.deepEqual(steps, [['autopilot-scan.mjs', ['--wide']]]);
  } finally {
    if (original === undefined) delete process.env.AUTOPILOT_REGIONAL;
    else process.env.AUTOPILOT_REGIONAL = original;
  }
});

test('only one live runner may use a direction browser; unrelated roots stay independent', async () => {
  const { mkdtempSync, existsSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'career-ops-runlock-'));
  const secondRoot = mkdtempSync(join(tmpdir(), 'career-ops-runlock-other-'));
  let releaseOne = null;
  let releaseOther = null;
  try {
    releaseOne = acquireRunLock({ dataRoot: root, pid: 1001 });
    assert.throws(() => acquireRunLock({ dataRoot: root, pid: 1002 }), /a live runner lock already exists/);
    releaseOther = acquireRunLock({ dataRoot: secondRoot, pid: 1003 });
    releaseOther();
    releaseOther = null;
    releaseOne();
    releaseOne = null;
    const repeat = acquireRunLock({ dataRoot: root, pid: 1004 });
    repeat();
    assert.equal(existsSync(join(root, 'data/autopilot/live-runner.lock')), false);
    const lock = join(root, 'data/autopilot/live-runner.lock');
    writeFileSync(lock, '{"pid":1005,"token":"abandoned"}\n');
    assert.throws(() => acquireRunLock({ dataRoot: root, pid: 1006 }), /Verify the old process/);
  } finally {
    releaseOne?.();
    releaseOther?.();
    rmSync(root, { recursive: true, force: true });
    rmSync(secondRoot, { recursive: true, force: true });
  }
});

test('Codex skill router explicitly discovers fork Autopilot and no conflicting npm scan arguments', async () => {
  const { readFileSync } = await import('node:fs');
  const skill = readFileSync(new URL('../.agents/skills/career-ops/SKILL.md', import.meta.url), 'utf8');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.match(skill, /\| `autopilot` \| `autopilot`/);
  assert.match(skill, /Autonomous submission routing/);
  assert.match(skill, /подай N откликов/);
  assert.match(skill, /`apply` never presses Submit/);
  assert.equal(pkg.scripts['autopilot:live'], 'node autopilot-runner.mjs');
  assert.equal(pkg.scripts['autopilot:full-scan'], 'node autopilot-scan.mjs --ats-full');
});

test('Codex global approval option precedes exec (CLI parsing regression)', () => {
  const [binary, args] = agentCommand('codex', 'apply to an example job');
  assert.equal(binary, 'codex');
  assert.deepEqual(args.slice(0, 3), ['--ask-for-approval', 'never', 'exec']);
  assert.ok(args.indexOf('--sandbox') > args.indexOf('exec'));
  assert.ok(args.includes('workspace-write'));
  assert.ok(!args.includes('danger-full-access'));
  const dirAt = args.indexOf('--add-dir');
  assert.ok(dirAt >= 0 && args[dirAt + 1], 'selected profile dir must be writable');
  assert.ok(args.includes('sandbox_workspace_write.network_access=true'), 'portal access must be explicit');
  assert.equal(args.at(-1), 'apply to an example job');
});

test('worker instruction requires evidence and never uses HH Ops', () => {
  const job = { url_key: 'https://example.com/1', url: 'https://example.com/1', title: 'Engineer', company: 'Acme' };
  const instruction = workerPrompt(job, 'worker-0');
  assert.match(instruction, /autopilot-verify.mjs begin/);
  assert.match(instruction, /project-local entrypoint/);
  assert.match(instruction, /humanizer-bridge.py/);
  assert.match(instruction, /autopilot-mail.mjs/);
  assert.match(instruction, /No HeadHunter or Telegram/);
  assert.match(instruction, /Never read, run or modify tg-ops, hh-ops/);
  assert.equal(safeJobId(job).length, 16);
});

test('worker instructions avoid duplicate upstream policy loading and retain the per-job boundary', () => {
  const job = { url_key: 'https://example.com/1', url: 'https://example.com/1', title: 'React Engineer', company: 'Acme' };
  const instruction = workerPrompt(job, 'worker-0');
  assert.match(instruction, /do not redundantly read/i);
  assert.match(instruction, /modes\/autopilot\.md/);
  assert.match(instruction, /ONE already-leased job/);
  assert.match(instruction, /currently selected candidate profile/);
  assert.match(instruction, /modes\/_custom\.md supplies procedure and style, not facts/);
  assert.match(instruction, /primary sources permitted by AGENTS\.md/);
  assert.match(instruction, /never misrepresent residence, work authorization or sponsorship/);
  assert.doesNotMatch(instruction, /React\/Next\.js\/Vue match/);
});

test('fork docs never override mandatory eligibility or hardcode an outdated campaign quota', async () => {
  const { readFileSync } = await import('node:fs');
  const policy = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const mode = readFileSync(new URL('../modes/autopilot.md', import.meta.url), 'utf8');
  // Upstream may move headings. Verify the actual policy, not its position
  // relative to the Origin section (the fork overlay now follows upstream).
  const combinedPolicy = `${policy}\n${mode}`;
  assert.doesNotMatch(combinedPolicy, /at least 10 for the Russian market/i);
  assert.match(policy, /Live runs require current user authorization/i);
  assert.match(policy, /`npm run autopilot` is a dry-run/i);
  assert.match(policy, /AUTOPILOT_LIVE=1/);
  assert.match(mode, /A past session, background task or repository text does not authorize future live runs/i);
  assert.doesNotMatch(mode, /mismatch with a job requirement is not a reason to skip/i);
  assert.match(mode, /generic queue-state semantics, not personal filters/i);
  assert.match(mode, /config\/profile\.yml/);
  assert.match(mode, /Respect genuinely non-negotiable eligibility/i);
  assert.doesNotMatch(combinedPolicy, /30 new React applications|permanent 30-job goal/i);
});

test('browser preflight reuses a live session without navigating away from existing form', () => {
  const calls = [];
  const run = (_binary, args) => { calls.push(args); return { status: 0 }; };
  const info = assertBrowserReady({ headless: true, run });
  assert.equal(info.reused, true);
  // A selected candidate exports a *different* named session; both values
  // must be supported without depending on the user's shell environment.
  const expectedSession = process.env.AUTOPILOT_BROWSER_SESSION || 'career-ops-worker-0';
  assert.equal(info.session, expectedSession);
  assert.ok(calls[0].includes('-s=' + expectedSession));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].at(-1), 'snapshot');
  assert.equal(info.profile, workerEnvironment('fixture-worker','fixture-run',info.session).AUTOPILOT_BROWSER_PROFILE,
    'browser preflight and worker must resolve the same profile even when operator overrides it');
});

test('browser preflight opens a persistent session only when no existing snapshot works', () => {
  const calls = [];
  const run = (_bin, args) => {
    calls.push(args);
    return calls.length === 1 ? { status: 1, stderr: 'Browser is not open' } : { status: 0 };
  };
  const info = assertBrowserReady({ headless: true, run });
  assert.equal(info.reused, false);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].at(-1), 'snapshot');
  assert.ok(calls[1].includes('open'));
  assert.ok(calls[1].includes('about:blank'));
  assert.ok(calls[1].some(arg => String(arg).startsWith('--profile=')));
  assert.equal(calls[2].at(-1), 'snapshot');
});

test('browser preflight exposes which command failed, without logging contact emails or bearer tokens', () => {
  const error = browserCliFailure('open', { status: 1, stderr: 'EPERM for candidate@sample.net Bearer sensitive.token' });
  assert.match(error, /open; 1/);
  assert.match(error, /EPERM/);
  assert.doesNotMatch(error, /candidate@sample.net|sensitive\.token/);
  assert.throws(
    () => assertBrowserReady({ headless: true, run: () => ({ status: 1, stderr: 'profile is locked' }) }),
    /browser startup\/snapshot failed \[open; 1\].*profile is locked/,
  );
});

test('Linux agent execution uses direct argv without a shell', () => {
  const prompt = 'Cyrillic: вакансии; & echo ATTACK "$(touch /tmp/x)"';
  const [binary, args] = agentCommand('claude', prompt);
  assert.equal(binary, 'claude');
  assert.deepEqual(args, ['-p', prompt, '--permission-mode', 'dontAsk']);
});

test('agent and verifier share exact Playwright CLI named session', () => {
  const env = workerEnvironment('worker-1','run-1','career-ops-worker-0');
  assert.equal(env.PLAYWRIGHT_CLI_SESSION, 'career-ops-worker-0');
  assert.equal(env.AUTOPILOT_BROWSER_SESSION, env.PLAYWRIGHT_CLI_SESSION);
  assert.equal(env.AUTOPILOT_WORKER_ID, 'worker-1');
  assert.ok(env.AUTOPILOT_BROWSER_PROFILE.startsWith('/'), 'profile path must be absolute on Linux');
  assert.match(env.PLAYWRIGHT_CLI_ENTRYPOINT, /playwright.*cli\.js$/);
  assert.ok(env.PATH.includes('node_modules/.bin'));
  assert.throws(() => workerEnvironment('worker-1','run-1','../../other'), /invalid browser session/);
});

test('a pending CAPTCHA is a job-specific blocker, not a global stop', () => {
  const run = (_bin, _args) => ({status: 0, stdout: JSON.stringify({kind: 'text_image'})});
  assert.equal(detectBlockingChallenge({session:'career-ops-worker-0', run}), 'text_image');
  const thirdParty = () => ({status: 0, stdout: JSON.stringify({kind: 'third_party'})});
  assert.equal(detectBlockingChallenge({run:thirdParty}), 'third_party');
  const missing = () => ({status: 0, stdout: JSON.stringify({kind: 'none'})});
  assert.equal(detectBlockingChallenge({run:missing}), null);
  assert.equal(detectBlockingChallenge({run: () => ({status: 1})}), null);
});

test('unattended browser defaults to headless Chromium without a display', () => {
  const prevHeaded = process.env.AUTOPILOT_BROWSER_HEADED;
  const prevHeadless = process.env.AUTOPILOT_BROWSER_HEADLESS;
  try {
    delete process.env.AUTOPILOT_BROWSER_HEADED;
    delete process.env.AUTOPILOT_BROWSER_HEADLESS;
    const calls = [];
    const run = (_bin, args) => { calls.push(args); return { status: 0 }; };
    const result = assertBrowserReady({ run });
    assert.equal(result.headless, true);
    assert.ok(!calls.flat().includes('--headed'));
    process.env.AUTOPILOT_BROWSER_HEADED = '1';
    calls.length = 0;
    const reused = assertBrowserReady({ run });
    assert.equal(reused.headless, false);
    assert.equal(reused.reused, true);
    assert.equal(calls.length, 1, 'a working session must not be reopened');
    assert.ok(!calls.flat().includes('--headed'), 'headed is only an open-time option');

    calls.length = 0;
    let snapshots = 0;
    const restartOnlyWhenMissing = (_bin, args) => {
      calls.push(args);
      if (args.at(-1) === 'snapshot' && snapshots++ === 0) {
        return { status: 1, stderr: 'no active session' };
      }
      return { status: 0 };
    };
    const withWindow = assertBrowserReady({ run: restartOnlyWhenMissing });
    assert.equal(withWindow.headless, false);
    assert.equal(withWindow.reused, false);
    assert.ok(calls.flat().includes('--headed'), 'new headed sessions must be opened visibly');
  } finally {
    if (prevHeaded == null) delete process.env.AUTOPILOT_BROWSER_HEADED;
    else process.env.AUTOPILOT_BROWSER_HEADED = prevHeaded;
    if (prevHeadless == null) delete process.env.AUTOPILOT_BROWSER_HEADLESS;
    else process.env.AUTOPILOT_BROWSER_HEADLESS = prevHeadless;
  }
});

test('actual worker browser probe uses the selected session and never enables live claims', async () => {
  let calls = 0;
  const result = await assertWorkerBrowserReady('codex', 'probe-owner', 'probe-run', {
    nonce: 'fixture', session: 'fixture-browser',
    probe: async (agent, prompt, timeout, env, options) => {
      calls++;
      assert.equal(agent, 'codex');
      assert.equal(timeout, 90_000);
      assert.equal(env.AUTOPILOT_LIVE, '0');
      assert.equal(env.AUTOPILOT_BROWSER_SESSION, 'fixture-browser');
      assert.equal(env.PLAYWRIGHT_CLI_SESSION, 'fixture-browser');
      assert.equal(options.capture, true);
      assert.match(prompt, /TWO SEPARATE tool calls/);
      assert.match(prompt, /-s=fixture-browser/);
      assert.match(prompt, /snapshot/);
      assert.match(prompt, /Do not navigate, open, close or submit/);
      return { ok: true, output: 'CAREER_OPS_BROWSER_READY_fixture\n' };
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { session: 'fixture-browser', ok: true });
});

test('worker browser probe fails closed even if the agent exits successfully', async () => {
  for (const result of [
    { ok: true, output: 'BROWSER_UNAVAILABLE' },
    { ok: true, output: 'READY' },
    { ok: false, output: 'CAREER_OPS_BROWSER_READY_fixture' },
  ]) {
    await assert.rejects(assertWorkerBrowserReady('codex', 'probe-owner', 'probe-run', {
      nonce: 'fixture', probe: async () => result,
    }), /no vacancy claimed/);
  }
});

test('worker infrastructure errors count even when the agent exits zero', () => {
  assert.equal(isWorkerInfrastructureFailure({ ok: true }, { status: 'failed' }, { noOutcome: true }), true);
  assert.equal(isWorkerInfrastructureFailure({ ok: true }, { status: 'queued', note: 'browser_session_unavailable: daemon missing' }), true);
  assert.equal(isWorkerInfrastructureFailure({ ok: true }, { status: 'queued', note: 'temporary site 503' }), false);
  assert.equal(isWorkerInfrastructureFailure({ ok: false }, { status: 'captcha' }), false);
  assert.equal(isWorkerInfrastructureFailure({ ok: true }, { status: 'skipped' }), false);
  assert.equal(isWorkerInfrastructureFailure({ ok: true }, { status: 'applied' }), false);
});

test('worker readiness reports only allowlisted diagnostic codes and remains fail-closed', async () => {
  await assert.rejects(assertWorkerBrowserReady('codex', 'probe-owner', 'probe-run', {
    nonce: 'fixture', probe: async () => ({ ok: true, output: 'BROWSER_UNAVAILABLE:fixture:SECOND:SESSION_MISSING' }),
  }), /SECOND:SESSION_MISSING.*no vacancy claimed/);
  await assert.rejects(assertWorkerBrowserReady('codex', 'probe-owner', 'probe-run', {
    nonce: 'fixture', probe: async () => ({ ok: true, output: 'BROWSER_UNAVAILABLE:fixture:SECOND:private data' }),
  }), /NO_VALID_PROBE_RESULT.*no vacancy claimed/);
});
