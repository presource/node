// @vitest-environment node
/**
 * Contract tests for the port probes `@presource/node` exports from
 * `src/network/port.ts`: `portListenerPids` and `portListenerProbe`.
 *
 * WHY THIS FILE EXISTS
 * The probes are load-bearing for the ownership-aware provider-port reap in
 * packages/underload/service/src/server/provider-process.ts, whose `reapProviderPort`
 * imports `killPort` and `portListenerProbe` from `@presource/node`. `killPort` is
 * PID-blind, so the supervisor needs a probe to tell "the previous gateway still
 * holds :5000" from "this is my own freshly-bound provider child". Before now the
 * only thing pinning that contract was injected `listenerPids` FAKES inside the
 * service package (provider-process.test.ts) — the real win32 `netstat` parsing
 * branch (`parseListenerPidsOnWin32`) had zero coverage anywhere.
 *
 * HOW THE SEAM WORKS (no production seam exists)
 * port.ts calls `execSync` directly — the probes go through `listenerPidsNow`, and
 * there is no injectable command runner — so `child_process` is mocked at the module
 * level. `vi.mock` is hoisted above imports, and `vi.hoisted` runs before the mock
 * factory, which is why `execSync` is created through it. Consequences the tests rely on:
 *   - no `lsof` / `netstat` / `findstr` binary has to exist on the host;
 *   - no real process is spawned and no port is bound, so the suite is hermetic and
 *     cannot interfere with the live :5000 gateway;
 *   - `process.platform` is read at CALL time (inside `listenerProbeCommand` and
 *     `parseListenerPids`), not at import time, so both branches are reachable in
 *     one file by redefining it per test.
 *
 * WIN32 OUTPUT IS SYNTHESIZED, NOT CAPTURED
 * The `netstat -ano` fixtures below are hand-built from the documented column layout
 * `Proto  Local Address  Foreign Address  State  PID` on a Linux host; they were not
 * captured from a real Windows machine. They are pinned at the parser seam (the exact
 * stdout string `execSync` would receive), so they exercise the real parsing logic —
 * but a future `netstat` column/format change is only caught if the fixture is updated.
 * Fixtures use CRLF line endings because that is what Windows tooling emits; the
 * parser tolerates it because `parseListenerPidsOnWin32` trims each line, and these
 * tests pin that.
 *
 * NOTE ON `killPort`: out of scope here. It is PID-blind and its failure mode is a
 * log line, whereas a parsing bug in `portListenerPids` silently changes WHETHER a
 * live provider child gets SIGKILLed, so coverage went there.
 *
 * `portListenerProbe` — the answered / could-not-answer split
 * The collapse pinned in the last block below was a real defect: the service wired
 * `portListenerPids` as its ownership probe, so "no lsof" and "lsof answered: nobody
 * is listening" were the same value and the `probe-failed` guard was dead code. The
 * fix adds a SECOND exported probe that reports answered vs could-not-answer; the
 * blocks at the bottom pin its exit-code classification on both platform paths,
 * including the win32 `findstr` exit-1-no-match case that MUST stay "answered" (a
 * healthy Windows host would otherwise never reap again).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Module-level spy standing in for child_process.execSync. `as never` on the generic
// keeps the mock's call signature (command, options) => string, which is all port.ts uses.
const execSync = vi.hoisted(() => vi.fn<(command: string, options?: unknown) => string>());

vi.mock('child_process', () => ({ execSync }));

// Imported through the package barrel on purpose: that is exactly how the consumer
// imports it (`reapProviderPort` in provider-process.ts), so these tests also pin
// the export.
import { portListenerPids, portListenerProbe } from '@presource/node';

// Probe port used by every fixture; 5000 is the real provider/gateway port so the
// fixtures stay readable next to the caller they protect.
const PORT = 5000;

const ORIGINAL_PLATFORM = process.platform;

/**
 * Force the platform branch that `listenerProbeCommand` and `parseListenerPids`
 * select at call time.
 * `process.platform` is a plain writable property in this Node build; redefine it
 * configurable so afterEach can restore the real value for the rest of the suite.
 */
const usePlatform = (platform: string): void => {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true, writable: true });
};

/** Feed `execSync` a stdout string, mimicking a zero-exit command. */
const answerWith = (stdout: string): void => {
    execSync.mockReturnValue(stdout);
};

/** Feed `execSync` a non-zero exit / missing-binary failure (what lsof & findstr really do). */
const failWith = (message: string, status: number): void => {
    execSync.mockImplementation(() => {
        throw Object.assign(new Error(message), { status });
    });
};

/**
 * The FULL execSync error shape, measured on this host with `yarn vite-node` rather
 * than guessed: execSync rejects with `{ status, signal, stdout, stderr }`, where
 * `stdout`/`stderr` are captured STRINGS (because of `encoding: 'utf-8'`) and `signal`
 * is null even for a signal-killed pipeline — the shell reports 128+signum in `status`
 * (measured: 143 for SIGTERM). `portListenerProbe`'s answered-vs-unanswered rule
 * (`isAnsweredNoMatch` / `isSilentChannel`) reads all four fields, so the fixtures
 * must carry all four.
 */
const failLike = (input: {
    message: string;
    status?: number | null;
    signal?: string | null;
    stdout?: string;
    stderr?: string;
}): void => {
    execSync.mockImplementation(() => {
        throw Object.assign(new Error(input.message), {
            status: input.status === undefined ? undefined : input.status,
            signal: input.signal === undefined ? null : input.signal,
            stdout: input.stdout ?? '',
            stderr: input.stderr ?? ''
        });
    });
};

// Join rows the way Windows tooling prints them: CRLF terminated, trailing newline.
const winStat = (...rows: string[]): string => rows.join('\r\n') + '\r\n';

beforeEach(() => {
    execSync.mockReset();
    // Default: the command runs, answers nothing, and exits 0. Individual tests override.
    answerWith('');
    usePlatform(ORIGINAL_PLATFORM);
});

afterEach(() => {
    usePlatform(ORIGINAL_PLATFORM);
});

describe('portListenerPids — linux/macOS lsof branch', () => {
    beforeEach(() => {
        // Anything other than win32 goes through parseListenerPidsOnOtherOS.
        usePlatform('linux');
    });

    it('should return the listener PIDs for a port that has a listener', () => {
        // Realistic `lsof -tiTCP:5000 -sTCP:LISTEN` stdout: one PID per line, newline
        // terminated. Two PIDs = two processes listening on the same port.
        answerWith('4242\n4300\n');

        expect(portListenerPids(PORT)).toEqual([4242, 4300]);

        // The exact command is part of the contract: dropping `-sTCP:LISTEN` would make
        // the probe also report client sockets, i.e. false owners.
        expect(execSync).toHaveBeenCalledTimes(1);
        expect(execSync).toHaveBeenCalledWith('lsof -tiTCP:5000 -sTCP:LISTEN', { encoding: 'utf-8' });
    });

    it('should collapse duplicate PIDs from a process holding several matching sockets', () => {
        // `lsof -ti` prints one line per matching file descriptor unless -t dedupes per
        // process; the Set in parseListenerPidsOnOtherOS is what makes a PID appear once.
        answerWith('4242\n4242\n4300\n');

        expect(portListenerPids(PORT)).toEqual([4242, 4300]);
    });

    it('should return no listeners when lsof exits 1 because nothing is listening', () => {
        // The ANSWERED "nobody is listening" case on unix: lsof prints nothing AND exits 1,
        // which execSync turns into a throw; the catch in portListenerPids turns that into [].
        failWith('Command failed: lsof -tiTCP:5000 -sTCP:LISTEN', 1);

        expect(portListenerPids(PORT)).toEqual([]);
    });

    it('should return no listeners when lsof answers with empty stdout', () => {
        // Zero exit, zero rows — the other way "no listeners" can arrive.
        answerWith('');

        expect(portListenerPids(PORT)).toEqual([]);
    });

    it('should ignore a non-numeric PID rather than return NaN', () => {
        // Defensive: a stray banner or a locale-dependent line must not leak NaN into a
        // caller's `listeners.includes(childPid)` check in reapProviderPort.
        answerWith('lsof: status error on -sTCP:LISTEN: Not supported\n4242\n');

        expect(portListenerPids(PORT)).toEqual([4242]);
    });
});

describe('portListenerPids — win32 netstat branch', () => {
    beforeEach(() => {
        // Forces parseListenerPidsOnWin32 — the branch that had no coverage at all
        // before this file existed.
        usePlatform('win32');
    });

    it('should return the PID of every LISTENING row for the port', () => {
        // Shape 1: TCP LISTENING. A dual-stack listener prints TWO rows (IPv4 + IPv6)
        // for one process, so the Set in parseListenerPidsOnWin32 collapses them to one PID.
        answerWith(winStat(
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       4242',
            '  TCP    [::]:5000              [::]:0                 LISTENING       4242'
        ));

        expect(portListenerPids(PORT)).toEqual([4242]);

        // The `":<port> "` pattern from listenerProbeCommand is part of the contract — the
        // trailing space is what stops :5000 matching :50001 at the tool level.
        expect(execSync).toHaveBeenCalledWith('netstat -ano | findstr ":5000 "', { encoding: 'utf-8' });
    });

    it('should return every distinct PID sharing one LISTENING port, in first-seen order', () => {
        // Shape 2: several PIDs on one port (SSEO / SO_REUSEADDR, plus the IPv6 duplicate
        // of the second PID). Result order is Set insertion order = netstat row order, so
        // a caller comparing arrays is deterministic.
        answerWith(winStat(
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       4242',
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       4300',
            '  TCP    [::]:5000              [::]:0                 LISTENING       4300'
        ));

        expect(portListenerPids(PORT)).toEqual([4242, 4300]);
    });

    it('should exclude a row for the port whose state is not LISTENING', () => {
        // Shape 3: TCP not-listening. The LOCAL address IS :5000 but the state is
        // ESTABLISHED — a client-side socket, not the port owner.
        answerWith(winStat(
            '  TCP    127.0.0.1:5000         127.0.0.1:54321        ESTABLISHED     9876'
        ));

        expect(portListenerPids(PORT)).toEqual([]);
    });

    it('should exclude a port that only appears as the remote (foreign) address', () => {
        // Shape 4: the probed port is the FOREIGN column, so PID 9876 is a client that
        // CONNECTED to :5000. Reporting it would make the supervisor reap a healthy
        // client of the gateway instead of the gateway itself.
        // IPv6 rows are included because `[::]:5000` must satisfy endsWith(':5000') only
        // in the LOCAL column parseListenerPidsOnWin32 checks, not incidentally.
        answerWith(winStat(
            '  TCP    127.0.0.1:54321        127.0.0.1:5000         ESTABLISHED     9876',
            '  TCP    [2001:db8::1]:54322    [2001:db8::1]:5000     ESTABLISHED     9876'
        ));

        expect(portListenerPids(PORT)).toEqual([]);
    });

    it('should exclude a TIME_WAIT row whose PID column is 0', () => {
        // Shape 5: PID 0 is the "no owning process" placeholder for orphaned TIME_WAIT
        // entries. PID 0 is a real, killable Windows process (System); parseListenerPidsOnWin32
        // drops it with `pid > 0` — a blind `taskkill /PID 0 /F` would be nonsense.
        answerWith(winStat(
            '  TCP    127.0.0.1:5000         127.0.0.1:54321        TIME_WAIT       0'
        ));

        expect(portListenerPids(PORT)).toEqual([]);
    });

    it('should exclude a LISTENING row whose port only contains the probed port as a suffix', () => {
        // Shape 6: decimal collision. :15000 ENDS WITH the digits "5000" but not with
        // ":5000", so the endsWith guard in parseListenerPidsOnWin32 rejects it. Were the guard a
        // bare `includes(port)`, the supervisor would treat an unrelated 15000 listener
        // as the :5000 owner and skip a reap it actually needed.
        answerWith(winStat(
            '  TCP    0.0.0.0:15000          0.0.0.0:0              LISTENING       7777',
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       4242'
        ));

        expect(portListenerPids(PORT)).toEqual([4242]);
    });

    it('should parse a full realistic netstat capture down to the owning PIDs only', () => {
        // All six shapes at once — the closest thing to a real `netstat -ano | findstr ":5000 "`.
        // Expected: exactly the two LISTENING owners, everything else dropped.
        answerWith(winStat(
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       4242',
            '  TCP    [::]:5000              [::]:0                 LISTENING       4300',
            '  TCP    0.0.0.0:15000          0.0.0.0:0              LISTENING       7777',
            '  TCP    127.0.0.1:5000         127.0.0.1:54321        ESTABLISHED     9001',
            '  TCP    127.0.0.1:54321        127.0.0.1:5000         ESTABLISHED     9876',
            '  TCP    [2001:db8::1]:54322    [2001:db8::1]:5000     ESTABLISHED     9876',
            '  TCP    127.0.0.1:54323        127.0.0.1:5000         TIME_WAIT       0'
        ));

        expect(portListenerPids(PORT)).toEqual([4242, 4300]);
    });

    it('should skip header and short rows that do not carry five columns', () => {
        // `findstr` filters header lines out in practice, but the `parts.length < 5`
        // guard in parseListenerPidsOnWin32 keeps a banner row from throwing on parts[3].
        answerWith(winStat(
            'Active Connections',
            ' Proto  Local Address          Foreign Address        State           PID',
            '',
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       4242'
        ));

        expect(portListenerPids(PORT)).toEqual([4242]);
    });

    it('should ignore a non-numeric PID column', () => {
        // A malformed/corrupt row must not surface NaN in the owner list the caller
        // compares against `childPid`.
        answerWith(winStat(
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       N/A'
        ));

        expect(portListenerPids(PORT)).toEqual([]);
    });
});

describe('portListenerPids — failure and edge behavior callers depend on', () => {
    it('should return [] and never throw when the win32 command exits non-zero', () => {
        usePlatform('win32');

        // `findstr` exits 1 when NOTHING matched, and 2 on a bad pattern / missing file.
        // The catch in portListenerPids swallows it, so it looks like "no listeners".
        failWith('FINDSTR: Line too long', 1);

        expect(() => portListenerPids(PORT)).not.toThrow();
        expect(portListenerPids(PORT)).toEqual([]);
    });

    it('should return [] and never throw when the tool binary is missing', () => {
        // exit 127 / ENOENT: `lsof: command not found` in a slim container image.
        usePlatform('linux');
        failWith('spawnSync lsof ENOENT', 127);

        expect(() => portListenerPids(PORT)).not.toThrow();
        expect(portListenerPids(PORT)).toEqual([]);
    });

    it('should return [] for whitespace-only and garbage output on both platforms', () => {
        // Whitespace-only: `''.trim().split('\n')` yields one empty row on win32
        // (skipped by the length guard) and Number('') === 0 on unix (dropped by > 0).
        for (const platform of ['linux', 'win32']) {
            usePlatform(platform);

            answerWith('\r\n\r\n');
            expect(portListenerPids(PORT)).toEqual([]);

            answerWith('The system cannot find the file specified.\r\n');
            expect(portListenerPids(PORT)).toEqual([]);
        }
    });

    /**
     * The contract the service package relies on, pinned AS IMPLEMENTED.
     *
     * `reapProviderPort` (packages/underload/service/src/server/provider-process.ts)
     * requires that a probe which CANNOT ANSWER is a different answer from one that
     * says "not our child": a THROWN probe becomes `reason: 'probe-failed'`, which
     * SKIPS the PID-blind kill while the child is still alive. The throw is the only
     * signal that branch has, and `portListenerPids` never throws:
     *
     *   export const portListenerPids = (port: number): number[] => {
     *       try { ... } catch { return []; }   // swallows every failure
     *   };
     *
     * While this function was the whole probe, `reapProviderPort`'s default
     * `listenerPids` seam wrapped exactly that, so `probeFailure` stayed undefined:
     * "unanswerable" and "answered: nobody is listening" collapsed into the same `[]`,
     * and the caller fell through to the PID-blind `killPort` — the exact hazard
     * `probe-failed` was added to avoid. That seam now defaults to
     * `probeListenerPids`, which wraps `portListenerProbe` (pinned in the blocks
     * below) and throws on the unanswered arm. This collapse stays pinned because
     * `portListenerPids` is still exported and must stay behaviourally identical for
     * existing callers.
     */
    it('should make an unanswerable probe indistinguishable from an answered "no listeners"', () => {
        for (const platform of ['linux', 'win32']) {
            usePlatform(platform);

            // Answered: the tool ran, matched nothing.
            answerWith('');
            const answered = portListenerPids(PORT);

            // Unanswerable: tool missing / crashed / unusable output.
            failWith(`${platform}: probe could not run`, 127);
            const unanswerable = portListenerPids(PORT);

            // Both are exactly [], and neither throws — equality is the whole problem:
            // `listeners.includes(childPid)` in `reapProviderPort` cannot tell them apart.
            expect(answered).toEqual([]);
            expect(unanswerable).toEqual([]);
            expect(unanswerable).toEqual(answered);
        }
    });

    it('should keep positive results distinguishable from a probe failure', () => {
        // The one case that DOES survive the collapse: when the probe can answer AND
        // finds the child, the caller sees the real PIDs and skips the reap.
        usePlatform('win32');
        answerWith(winStat(
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       4242'
        ));

        expect(portListenerPids(PORT)).toEqual([4242]);

        failWith('netstat: access denied', 5);

        expect(portListenerPids(PORT)).toEqual([]);
    });
});

/**
 * `portListenerProbe`: the ANSWERED / COULD-NOT-ANSWER split.
 *
 * The rule under test (port.ts `isAnsweredNoMatch`): a thrown execSync error counts
 * as an ANSWER only when it is a clean exit 1 with BOTH output channels silent. Both
 * tools use exactly that shape for "I looked and found nothing":
 *   - win32: `findstr` exits 1 when NOTHING matched — the normal no-listener answer.
 *     Classifying it as a failure would turn every healthy Windows host into a
 *     permanent could-not-answer and disable the provider-port hand-over.
 *   - unix: `lsof` exits 1 when no process matched the selection criteria.
 * Everything else (127/missing tool, signal death, exit > 1, exit 1 that printed
 * something) is could-not-answer, i.e. the caller must NOT take a PID-blind kill.
 */
describe('portListenerProbe — linux/macOS lsof branch', () => {
    beforeEach(() => {
        usePlatform('linux');
    });

    it('should answer with the listener PIDs the tool printed', () => {
        answerWith('4242\n4300\n');

        expect(portListenerProbe(PORT)).toEqual({ answered: true, pids: [4242, 4300] });

        // Same command as `portListenerPids` — the two exported probes share one
        // command builder, so neither can drift to a different tool invocation.
        expect(execSync).toHaveBeenCalledWith('lsof -tiTCP:5000 -sTCP:LISTEN', { encoding: 'utf-8' });
    });

    it('should answer "no listeners" when lsof exits 0 with empty stdout', () => {
        answerWith('');

        expect(portListenerProbe(PORT)).toEqual({ answered: true, pids: [] });
    });

    it('should answer "no listeners" when lsof exits 1 silently (its documented no-match exit)', () => {
        // The shape that `portListenerPids` used to collapse into a failure: exit 1,
        // nothing on either channel (measured silent-error shape).
        failLike({ message: 'Command failed: lsof -tiTCP:5000 -sTCP:LISTEN', status: 1 });

        expect(portListenerProbe(PORT)).toEqual({ answered: true, pids: [] });
    });

    it('should report could-not-answer when the lsof binary is missing (exit 127)', () => {
        // A slim container without lsof: the shell answers 127 and says "not found".
        failLike({
            message: 'Command failed: lsof -tiTCP:5000 -sTCP:LISTEN',
            status: 127,
            stderr: '/bin/sh: 1: lsof: not found\n'
        });

        expect(portListenerProbe(PORT)).toEqual({
            answered: false,
            pids: [],
            // The reason string is what the service layer embeds verbatim in its
            // `probe-failed` warning, so the command and exit code are pinned too.
            error: 'lsof -tiTCP:5000 -sTCP:LISTEN — Command failed: lsof -tiTCP:5000 -sTCP:LISTEN (exit 127)'
        });
    });

    it('should report could-not-answer when the tool was killed (shell-reported 128+signum)', () => {
        // Measured: an execSync pipeline killed by SIGTERM reports status 143 with
        // signal null, because the shell — not Node — saw the death.
        failLike({
            message: 'Command failed: lsof -tiTCP:5000 -sTCP:LISTEN',
            status: 143,
            stderr: 'Terminated\n'
        });

        expect(portListenerProbe(PORT)).toEqual({
            answered: false,
            pids: [],
            error: 'lsof -tiTCP:5000 -sTCP:LISTEN — Command failed: lsof -tiTCP:5000 -sTCP:LISTEN (exit 143)'
        });
    });

    it('should report could-not-answer when Node itself reports the killing signal', () => {
        // The other signal shape (status null + signal set), e.g. the shell process
        // being killed outright. No status means no answer.
        failLike({ message: 'Command failed: lsof -tiTCP:5000 -sTCP:LISTEN', status: null, signal: 'SIGKILL' });

        expect(portListenerProbe(PORT)).toEqual({
            answered: false,
            pids: [],
            error: 'lsof -tiTCP:5000 -sTCP:LISTEN — Command failed: lsof -tiTCP:5000 -sTCP:LISTEN (signal SIGKILL)'
        });
    });

    it('should report could-not-answer for a chatty exit 1 (stderr without stdout)', () => {
        // AMBIGUOUS BY DESIGN: lsof can warn on stderr while exiting 1. The tool did
        // not stay silent, so the answer cannot be trusted and the conservative side
        // (skip the PID-blind kill) wins.
        failLike({
            message: 'Command failed: lsof -tiTCP:5000 -sTCP:LISTEN',
            status: 1,
            stderr: 'lsof: WARNING: can\'t stat() fuse podman mount\n'
        });

        expect(portListenerProbe(PORT)).toEqual({
            answered: false,
            pids: [],
            error: 'lsof -tiTCP:5000 -sTCP:LISTEN — Command failed: lsof -tiTCP:5000 -sTCP:LISTEN (exit 1)'
        });
    });

    it('should report could-not-answer for exit 1 that still printed rows', () => {
        // A failing exit that carries output is not a complete answer either — the
        // run may have been truncated, and a partial owner list is worse than none.
        failLike({ message: 'Command failed: lsof -tiTCP:5000 -sTCP:LISTEN', status: 1, stdout: '4242\n' });

        expect(portListenerProbe(PORT)).toEqual({
            answered: false,
            pids: [],
            error: 'lsof -tiTCP:5000 -sTCP:LISTEN — Command failed: lsof -tiTCP:5000 -sTCP:LISTEN (exit 1)'
        });
    });
});

describe('portListenerProbe — win32 netstat branch', () => {
    beforeEach(() => {
        usePlatform('win32');
    });

    it('should answer with the LISTENING owner PIDs the netstat rows name', () => {
        answerWith(winStat(
            '  TCP    0.0.0.0:5000           0.0.0.0:0              LISTENING       4242',
            '  TCP    [::]:5000              [::]:0                 LISTENING       4242'
        ));

        expect(portListenerProbe(PORT)).toEqual({ answered: true, pids: [4242] });

        expect(execSync).toHaveBeenCalledWith('netstat -ano | findstr ":5000 "', { encoding: 'utf-8' });
    });

    it('should answer "no listeners" for the win32 findstr exit-1-no-match case', () => {
        // THE CRUX. `netstat -ano | findstr ":5000 "` exits 1 whenever nothing matched
        // — that is the NORMAL healthy-host answer, not a failure. Were this
        // classified could-not-answer, a Windows supervisor would never reap again.
        failLike({ message: 'Command failed: netstat -ano | findstr ":5000 "', status: 1 });

        expect(portListenerProbe(PORT)).toEqual({ answered: true, pids: [] });
    });

    it('should answer "no listeners" when findstr matched nothing and exited 0', () => {
        // The other no-listener arrival on win32 (tool exits 0, empty stdout).
        answerWith('');

        expect(portListenerProbe(PORT)).toEqual({ answered: true, pids: [] });
    });

    it('should report could-not-answer when netstat itself is missing under cmd.exe', () => {
        // The nastiest real-host shape: a missing `netstat` makes cmd.exe print
        // "not recognized" on STDERR, but the PIPELINE still exits with FINDSTR's
        // code, which is 1-for-no-match. Silent-on-both is what separates it from the
        // answered case above; the stderr line makes it could-not-answer.
        failLike({
            message: 'Command failed: netstat -ano | findstr ":5000 "',
            status: 1,
            stderr: '\'NETSTAT.EXE\' is not recognized as an internal or external command\r\n'
        });

        expect(portListenerProbe(PORT)).toEqual({
            answered: false,
            pids: [],
            error: 'netstat -ano | findstr ":5000 " — Command failed: netstat -ano | findstr ":5000 " (exit 1)'
        });
    });

    it('should report could-not-answer for a findstr usage/regex error (exit 2)', () => {
        // findstr exits 2 on a bad pattern or unreadable file — a genuine failure,
        // distinct from its 1-for-no-match.
        failLike({ message: 'Command failed: netstat -ano | findstr ":5000 "', status: 2, stderr: 'FINDSTR: Cannot open\r\n' });

        expect(portListenerProbe(PORT)).toEqual({
            answered: false,
            pids: [],
            error: 'netstat -ano | findstr ":5000 " — Command failed: netstat -ano | findstr ":5000 " (exit 2)'
        });
    });
});
