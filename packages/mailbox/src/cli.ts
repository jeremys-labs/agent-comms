#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { AgentMailRefusal, createAgentMailStore, type AgentMailPriority, type AgentMailStatus, type AgentMailType } from './index.js';
import { buildBranchReviewManifest } from './branch-review-manifest.js';
import { parseRecipients } from './recipients.js';

interface ParsedArgs {
  command: string;
  options: Map<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = '', ...rest] = argv;
  const options = new Map<string, string | boolean>();

  for (let i = 0; i < rest.length; i += 1) {
    const current = rest[i];
    if (!current?.startsWith('--')) continue;
    const key = current.slice(2);
    const next = rest[i + 1];
    if (!next || next.startsWith('--')) {
      options.set(key, true);
      continue;
    }
    options.set(key, next);
    i += 1;
  }

  return { command, options };
}

function getRequired(options: Map<string, string | boolean>, key: string): string {
  const value = options.get(key);
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Missing required --${key}`);
  }
  return value.trim();
}

function getOptional(options: Map<string, string | boolean>, key: string): string | undefined {
  const value = options.get(key);
  return typeof value === 'string' ? value.trim() : undefined;
}

function getBoolean(options: Map<string, string | boolean>, key: string): boolean {
  return options.get(key) === true;
}

/**
 * Exit codes. A REFUSAL gets its own code per rule, because a caller scripting
 * this CLI has to be able to tell "the rules said no" from "you typed it wrong".
 *
 *   1 = usage, or any other failure (an uncaught throw lands here)
 *   2 = refused: the agent-time deferral rule
 *   3 = refused: not authorized
 *
 * These are an INTERFACE. Other agents branch on them, so a value here is not
 * free to change once shipped.
 */
export const EXIT_REFUSED_AGENT_TIME = 2;
export const EXIT_REFUSED_AUTHORIZATION = 3;

/**
 * Write a refusal and exit with its code -- the single path for every "the rules
 * said no" outcome.
 *
 * This was inlined in `enforceAgentTimeRule` and is extracted here because the
 * reply-authorization refusal needs the identical treatment, and two near-copies
 * of "stderr then exit" is how one of them quietly goes back to throwing. One
 * chokepoint that is tested beats two where only one is reachable.
 *
 * Exits DIRECTLY rather than throwing, which is the property being preserved: a
 * throw reaches the top level as an uncaught exception with a Node stack trace,
 * and a stack trace reads as "the tool broke" rather than "rewrite your command".
 */
function refuse(message: string, code: number): never {
  process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
  process.exit(code);
}

/**
 * The agent-time deferral rule, enforced at the TRANSPORT rather than per runtime.
 *
 * Rule: ~/.claude/rules/agent-time-and-deferral.md. It used to run only as a Claude
 * PreToolUse Bash hook, so Codex turns and MCP tools bypassed it entirely -- the
 * structural gap in hercule's review (A.4: "transport cannot be fixed inside a Bash
 * hook"). Enforcing it here means it applies to every runtime that sends mail.
 *
 * The REGEXES ARE NOT DUPLICATED HERE. This shells out to the one implementation in
 * SHARED/hooks/deferral_check.py, which the Bash hook imports directly. A second
 * copy in TypeScript is how the two surfaces would drift.
 *
 * FAILS OPEN, deliberately (isla's decision): mail must not depend on the guard
 * being healthy, so a missing interpreter or a broken checker warns and permits.
 * But a fail-open is JOURNALLED with its own kind, because stderr alone is a log
 * nobody reads -- a broken checker has to show up as a run of fail-opens rather
 * than as a quiet, compliant fleet.
 */
const DEFERRAL_CHECKER =
  process.env.DEFERRAL_CHECK ?? '/Volumes/Repo-Drive/agents/SHARED/hooks/deferral_check.py';
// JOURNAL ROUTING -- a MIRROR of deferral_check.resolve_journal, and the duplication is
// unavoidable: this file is TypeScript and cannot import the Python resolver. Parity is
// therefore asserted by a test that reads the SAME shared case table the Python suite
// reads (SHARED/hooks/journal-routing-cases.json), because a hand-copied arm list across
// two languages drifts exactly the way the four inlined send regexes in
// guard-message-body.py did -- and that drift is only discovered when it matters.
//
// hercule's rule (msg_6961be83): divert ONLY on an explicit positive marker; ANY
// ambiguity goes to the LIVE report. A stray probe row is noise you can filter; a dropped
// block is evidence that never existed. Pick the error you can see.
//
// BLANK IS ABSENT, and this is where the two implementations DISAGREED before this change:
// `process.env.X ?? default` falls back only on null/undefined, so an empty or whitespace
// DEFERRAL_GUARD_JOURNAL was used AS THE PATH -- and path.dirname('') is '.', which writes
// deferral-guard.jsonl into whatever directory the CLI happened to run in. Python treats
// blank as absent. The shared table has that case.
function reportsDir(): string {
  return (process.env.DEFERRAL_GUARD_REPORTS_DIR ?? '').trim()
    || '/Volumes/Repo-Drive/agents/SHARED/reports';
}

// ONE branch structure, two accessors. The route STRING is not decoration: isla
// quarantines test residue with a one-line filter on `journal_route`, so if this path
// stamped different strings from Python's for the same environment, the filter would
// silently cover only two of the three paths -- the hole would move, not close
// (hercule's acceptance criterion). The strings therefore MIRROR
// deferral_check.resolve_journal byte for byte, and the shared case table pins each one
// so neither language can drift alone.
export function resolveJournalRoute(): { path: string; why: string } {
  const explicit = (process.env.DEFERRAL_GUARD_JOURNAL ?? '').trim();
  if (explicit) return { path: explicit, why: 'explicit DEFERRAL_GUARD_JOURNAL' };
  const probe = (process.env.DEFERRAL_GUARD_PROBE ?? '').trim().toLowerCase();
  if (probe && !['0', 'false', 'no'].includes(probe)) {
    return {
      path: `${reportsDir()}/deferral-guard.test-fixtures.jsonl`,
      why: `DEFERRAL_GUARD_PROBE=${probe}`,
    };
  }
  return {
    path: `${reportsDir()}/deferral-guard.jsonl`,
    why: 'no marker: live (fail-safe)',
  };
}

export function resolveJournal(): string {
  return resolveJournalRoute().path;
}

function journalDeferralEvent(kind: string, fields: Record<string, unknown>): void {
  // Written here rather than through the Python module for one reason: when the
  // interpreter is what failed, Python cannot be the thing that records it.
  // Resolved PER EVENT, not at module load: a harness that sets the marker after importing
  // must still be diverted, and resolving once at load is how it writes where it did not
  // intend to.
  const route = resolveJournalRoute();
  try {
    fs.mkdirSync(path.dirname(route.path), { recursive: true });
    fs.appendFileSync(
      route.path,
      `${JSON.stringify({
        ts: Date.now() / 1000,
        kind,
        source: 'agent-mail-cli',
        // Stamped on EVERY route, matching the Python writer's field and vocabulary, so a
        // row from any of the three paths can be traced to the rule that placed it -- and
        // so the quarantine filter is genuinely cross-path.
        journal_route: route.why,
        ...fields,
      })}\n`,
    );
  } catch {
    /* logging must never break a send */
  }
}

function enforceAgentTimeRule(body: string, options: Map<string, string | boolean>): void {
  const waitsOn = getOptional(options, 'waits-on');
  if (waitsOn && waitsOn.length >= 7) return; // a named external blocker, kept in metadata

  const result = spawnSync(process.env.DEFERRAL_CHECK_PYTHON ?? '/usr/bin/python3',
    [DEFERRAL_CHECKER, '--stdin', '--source', 'agent-mail-cli'],
    { input: body, encoding: 'utf8' });

  if (result.error || result.status !== 0) {
    const reason = result.error ? String(result.error) : `checker exit ${result.status}`;
    journalDeferralEvent('fail-open', { reason });
    process.stderr.write(
      `agent-time rule NOT CHECKED (${reason}). Sending anyway; the event is in ` +
        `${resolveJournal()}.\n`,
    );
    return;
  }

  let hits: Array<[string, string, string]> = [];
  try {
    hits = (JSON.parse(result.stdout).hits ?? []) as Array<[string, string, string]>;
  } catch (err) {
    journalDeferralEvent('fail-open', { reason: `unparseable checker output: ${String(err)}` });
    process.stderr.write('agent-time rule NOT CHECKED (unparseable checker output).\n');
    return;
  }
  if (hits.length === 0) return;

  journalDeferralEvent('block', { hits });
  const lines = hits.slice(0, 5).map(([kind, word, snippet]) => `  - ${kind}: '${word}' in: ${snippet}`);
  // Written to stderr and exited DIRECTLY rather than thrown. A thrown Error
  // reached the top level as an uncaught exception with a Node stack trace (isla,
  // 2026-11-07), and it exited 1 -- the same code as a usage error.
  //
  // That is worse than cosmetic. A stack trace reads as "the tool broke", not
  // "rewrite your message", so a DELIBERATE REFUSAL gets misread as a
  // malfunction; and sharing exit 1 with usage errors means no caller can tell a
  // policy refusal from a malformed command. A refusal is a completed operation
  // that said no, and it needs its own code.
  //
  //   2 = refused by this rule      1 = usage or any other failure
  refuse(
    'BLOCKED (agent-time rule, ~/.claude/rules/agent-time-and-deferral.md): this message ' +
      'defers work or estimates it in human time.\n' +
      `${lines.join('\n')}\n` +
      'Agents work around the clock. Rewrite with a minutes estimate and do the work now. ' +
      'If there is a REAL external blocker (a human\'s answer, a third party, a scheduled ' +
      'event, a usage cap, or named higher-priority work), pass it as metadata: ' +
      '--waits-on "<the blocker>".',
    EXIT_REFUSED_AGENT_TIME,
  );
}

function readBody(options: Map<string, string | boolean>): string {
  const body = getOptional(options, 'body');
  const bodyFile = getOptional(options, 'body-file');
  const resolved = bodyFile ? fs.readFileSync(bodyFile, 'utf8') : body;
  if (!resolved) throw new Error('Missing body content. Use --body or --body-file');
  // Enforced HERE because this is the single function both `send` and `reply` use
  // to obtain a body, so a future subcommand cannot acquire one unchecked.
  enforceAgentTimeRule(resolved, options);
  return resolved;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

const USAGE = `agent-mail — durable local mailbox for agent-to-agent coordination

Usage: agent-mail <command> [options]

Commands:
  send    --from <agent> --to <agent[,agent...]> --type <type> --subject <s> (--body <md> | --body-file <path>)
          [--project <p>] [--priority low|normal|high] [--requires-response]
          [--waits-on "<external blocker>"]   (agent-time rule override, kept in metadata)
  inbox   --agent <agent> [--status new|acked|closed]   (closed excluded unless --status given)
  list-open   (all non-closed messages across recipients; read-only rollup interface)
  ack     --agent <agent> --id <messageId>
  reply   --agent <agent> --id <messageId> (--body <md> | --body-file <path>)
          [--subject <s>] [--priority low|normal|high] [--requires-response]
  close   --agent <agent> --id <messageId>
  thread  (--id <messageId> | --correlation-id <corrId>)
  branch-manifest --repo <path> [--base origin/main] [--branch HEAD]
          --test-command <command> [--output <path>]
  help    Show this help

Environment:
  AGENT_MAIL_DIR            Directory holding the shared agent_mail.db (required)
  AGENT_MAIL_ALLOW_DEFAULT  Set to 1 to opt into the default dir when AGENT_MAIL_DIR is unset

Types: question, decision_request, handoff, status, artifact, note, alert

Handoff bodies must include non-empty lines for: Owner, Next action, Artifact,
and Verification status.
`;

function isHelpRequest(argv: string[]): boolean {
  return argv.length === 0 || argv.some((arg) => arg === 'help' || arg === '--help' || arg === '-h');
}

function main(): void {
  const argv = process.argv.slice(2);

  // Detect help before opening the store: `--help`/`-h` land in the command
  // position, so the store must not be constructed (its AGENT_MAIL_DIR guard
  // would turn a plain help request into an env-var error).
  if (isHelpRequest(argv)) {
    process.stdout.write(USAGE);
    return;
  }

  const { command, options } = parseArgs(argv);
  if (command === 'branch-manifest') {
    const manifest = buildBranchReviewManifest({
      repoPath: getOptional(options, 'repo') ?? process.cwd(),
      baseRef: getOptional(options, 'base') ?? 'origin/main',
      branchRef: getOptional(options, 'branch') ?? 'HEAD',
      testCommand: getRequired(options, 'test-command'),
    });
    const output = getOptional(options, 'output');
    if (output) {
      fs.writeFileSync(output, manifest);
    } else {
      process.stdout.write(manifest);
    }
    return;
  }
  const store = createAgentMailStore();

  try {
    switch (command) {
      case 'send': {
        const common = {
          fromAgent: getRequired(options, 'from'),
          type: getRequired(options, 'type') as AgentMailType,
          subject: getRequired(options, 'subject'),
          bodyMd: readBody(options),
          relatedProject: getOptional(options, 'project'),
          requiresResponse: getBoolean(options, 'requires-response'),
          priority: (getOptional(options, 'priority') as AgentMailPriority | undefined) ?? 'normal',
          waitsOn: getOptional(options, 'waits-on'),
        };
        const messages = parseRecipients(getRequired(options, 'to')).map((toAgent) =>
          store.send({ ...common, toAgent })
        );
        printJson(messages.length === 1 ? messages[0] : messages);
        break;
      }
      case 'inbox': {
        const messages = store.listInbox({
          agent: getRequired(options, 'agent'),
          status: getOptional(options, 'status') as AgentMailStatus | undefined,
        });
        printJson(messages);
        break;
      }
      case 'list-open': {
        printJson(store.listOpen().map((message) => ({
          id: message.id,
          fromAgent: message.fromAgent,
          toAgent: message.toAgent,
          status: message.status,
          type: message.type,
          createdAt: message.createdAt,
          subject: message.subject,
          requiresResponse: message.requiresResponse,
        })));
        break;
      }
      case 'ack': {
        const message = store.ackMessage(getRequired(options, 'agent'), getRequired(options, 'id'));
        printJson(message);
        break;
      }
      case 'reply': {
        const message = store.reply({
          actorAgent: getRequired(options, 'agent'),
          messageId: getRequired(options, 'id'),
          bodyMd: readBody(options),
          subject: getOptional(options, 'subject'),
          requiresResponse: getBoolean(options, 'requires-response'),
          priority: getOptional(options, 'priority') as AgentMailPriority | undefined,
          waitsOn: getOptional(options, 'waits-on'),
        });
        printJson(message);
        break;
      }
      case 'close': {
        const message = store.closeMessage(getRequired(options, 'agent'), getRequired(options, 'id'));
        printJson(message);
        break;
      }
      case 'thread': {
        const messageId = getOptional(options, 'id');
        const correlationId = getOptional(options, 'correlation-id');
        if (!messageId && !correlationId) {
          throw new Error('Missing --id or --correlation-id');
        }
        const resolvedCorrelationId = correlationId ?? store.getMessage(messageId!)?.correlationId;
        if (!resolvedCorrelationId) throw new Error(`Message not found: ${messageId}`);
        printJson(store.getThread(resolvedCorrelationId));
        break;
      }
      default:
        throw new Error(`Unsupported command: ${command}`);
    }
  } finally {
    store.close();
  }
}

/**
 * The store raises a refusal as a TYPE (`AgentMailRefusal`), and this is where it
 * becomes an exit code. Caught at the top level rather than per-subcommand so a
 * future command that refuses gets the clean path for free instead of having to
 * remember it.
 *
 * Everything else still propagates untouched and exits 1 -- a genuine failure
 * SHOULD print its stack, because unlike a refusal it is a thing to debug.
 */
try {
  main();
} catch (err) {
  if (err instanceof AgentMailRefusal) {
    refuse(`REFUSED: ${err.message}`, EXIT_REFUSED_AUTHORIZATION);
  }
  throw err;
}
