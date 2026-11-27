// TCP port helpers: free a port (`killPort`) and ask who currently owns it
// (`portListenerPids`, `portListenerProbe`).
import { execSync } from 'child_process';
import { EMPTY_STRING, isInvalid, stringSwitch } from '@presource/core';

// Frees `port` by killing whatever the platform tools report for it:
// `netstat -ano | findstr ":<port> "` on win32, `lsof -ti tcp:<port>` elsewhere.
// Two properties callers need to know:
//   - it is PID-blind — every PID the command prints is killed, with no idea who
//     owns it;
//   - it is broader than the probes below: neither kill command filters on
//     LISTENING (`lsof` has no `-sTCP:LISTEN`, and the win32 parser reads the PID
//     column of any matched row), so a client socket touching the port is reaped
//     as well.
// A port with nothing on it is not an error: the command exits non-zero, and the
// catch turns that into a log line.
export const killPort = (port: number): void => {
    try {
        stringSwitch(process.platform, {
            win32: () => killPortOnWin32(port),
            default: () => killPortOnOtherOS(port)
        });
    } catch {
        // No process found on the port — nothing to kill
        console.log(`Nothing is running on port: ${port}`);
    }
};

// PIDs currently LISTENING on the port, or [] when nothing is (or when the
// platform tool cannot answer). killPort above is PID-blind, so a caller that
// must NOT kill a listener it owns — a supervisor and its own child — needs
// this probe to tell ownership from a stale process before reaping.
//
// KEPT FOR EXISTING CALLERS, behaviour unchanged (same command, same parser,
// same swallow-everything catch). Its blind spot is exactly why
// `portListenerProbe` below exists: an answered "nobody is listening" and a
// tool that could not run both arrive as []. A caller that must tell those
// apart — the supervisor deciding whether a PID-blind kill is safe — has to
// use the probe, not this.
export const portListenerPids = (port: number): number[] => {
    try {
        return listenerPidsNow(port);
    } catch {
        // Nothing listening (lsof exits 1) or no lsof/netstat available.
        return [];
    }
};

/**
 * `portListenerProbe` outcome. `answered: true` means the platform tool RAN and
 * reported: `pids` are its listeners, possibly none. `answered: false` means the
 * tool could not run at all (missing binary, crashed/killed command, unusable
 * exit), so NOTHING is known about the port — which a caller must never read as
 * "no listeners". `pids: []` is pinned on the unanswered arm so a caller that
 * reads `pids` without checking `answered` still gets an empty list.
 */
export type PortListenerProbeResult =
    | { answered: true; pids: number[] }
    | { answered: false; pids: []; error: string };

/**
 * The ownership probe for callers that must NOT take a PID-blind kill on an
 * assumption. Same commands, same parsing as `portListenerPids`; the only
 * difference is that a failure is reported instead of collapsed into [].
 * Never throws: the `error` string is the operator-facing reason (command +
 * exit status), ready to embed in a warning.
 */
export const portListenerProbe = (port: number): PortListenerProbeResult => {
    try {
        return { answered: true, pids: listenerPidsNow(port) };
    } catch (error) {
        // Both tools say "I looked and found nothing" the same way: exit 1 with
        // NO output on either channel. Measured through execSync on this host:
        // `exit 1` gives { status: 1, signal: null, stdout: '', stderr: '' }.
        //   - win32: `findstr` exits 1 when NOTHING matched — the normal
        //     no-listener answer for `netstat -ano | findstr ":<port> "`. Treating
        //     it as a failure would turn every healthy host into a permanent
        //     "cannot answer" and disable the hand-over entirely.
        //   - other OS: `lsof` exits 1 when no process matched the selection.
        if (isAnsweredNoMatch(error)) return { answered: true, pids: [] };

        return { answered: false, pids: [], error: describeProbeFailure(port, error) };
    }
};

// Runs the platform command and parses it; throws on any non-zero exit, which is
// what lets both exported probes share one command and one parser (no drift).
const listenerPidsNow = (port: number): number[] => (
    parseListenerPids(execSync(listenerProbeCommand(port), { encoding: 'utf-8' }), port)
);

// The exact command per platform. Part of the contract, pinned by tests: e.g.
// dropping `-sTCP:LISTEN` would report client sockets as owners, and the
// trailing space in the findstr pattern is what stops :5000 matching :50001.
const listenerProbeCommand = (port: number): string => (
    process.platform === 'win32'
        ? `netstat -ano | findstr ":${port} "`
        : `lsof -tiTCP:${port} -sTCP:LISTEN`
);

const parseListenerPids = (output: string, port: number): number[] => (
    process.platform === 'win32' ? parseListenerPidsOnWin32(output, port) : parseListenerPidsOnOtherOS(output)
);

const parseListenerPidsOnWin32 = (output: string, port: number): number[] => {
    const pids = new Set<number>();
    for (const line of output.trim().split('\n')) {
        const parts = line.trim().split(/\s+/);
        // netstat columns: Proto  Local  Foreign  State  PID. Only a LISTENING
        // row whose LOCAL address names the port is a listener; an established
        // connection to the same port belongs to a client, not an owner.
        if (parts.length < 5 || parts[3] !== 'LISTENING' || !parts[1].endsWith(`:${port}`)) continue;
        const pid = Number(parts[4]);
        if (Number.isInteger(pid) && pid > 0) pids.add(pid);
    }

    return [...pids];
};

const parseListenerPidsOnOtherOS = (output: string): number[] => (
    [...new Set(
        output
            .trim()
            .split('\n')
            .map((line) => Number(line.trim()))
            .filter((pid) => Number.isInteger(pid) && pid > 0)
    )]
);

/**
 * Is this thrown execSync error the ANSWERED "no listeners" shape?
 * True only for a clean exit-1 with BOTH output channels silent. Everything else
 * is "could not answer", including the ambiguous real-host shapes:
 *   - exit 127 / no status at all: missing tool (`lsof: not found` measured as
 *     { status: 127, stdout: '', stderr: '…not found' }).
 *   - signal death: Node reports `signal`, or the shell reports 128+signum
 *     (measured: status 143 for SIGTERM) — never 1.
 *   - exit 1 WITH output: cmd.exe prints "'NETSTAT.EXE' is not recognized" and
 *     the pipeline still exits 1 (findstr's code), and `FINDSTR: Line too long`
 *     also exits 1. Silent-on-both is the only unambiguous no-match shape, and
 *     guessing the other way (kill blindly) is the dangerous direction.
 * A channel the runtime did not capture (undefined/null) counts as silent, so an
 * older Node that leaves `stderr` unset still answers instead of disabling the
 * hand-over; a captured-but-empty string is silent too.
 */
const isAnsweredNoMatch = (error: unknown): boolean => {
    const failure = error as { signal?: unknown; status?: unknown; stdout?: unknown; stderr?: unknown };

    if (failure?.status !== 1 || !isSilentChannel(failure.signal)) return false;

    return isSilentChannel(failure.stdout) && isSilentChannel(failure.stderr);
};

// undefined/null (channel not captured), ''/whitespace string, or a zero-length
// Buffer all mean "the tool printed nothing".
const isSilentChannel = (value: unknown): boolean => {
    if (isInvalid(value)) return true;
    if (typeof value === 'string') return value.trim() === EMPTY_STRING;
    if (typeof (value as { length?: unknown }).length === 'number') return (value as { length: number }).length === 0;

    return false;
};

// The reason string is embedded verbatim in the service layer's `probe-failed`
// warning, so it names the failing command and the exit status/signal — execSync's
// bare "Command failed: …" line does not say why.
const describeProbeFailure = (port: number, error: unknown): string => {
    const failure = error as { message?: unknown; signal?: unknown; status?: unknown } | undefined;
    const message = typeof failure?.message === 'string' && failure.message.trim() !== EMPTY_STRING
        ? failure.message.trim()
        : 'unknown error';
    const cause = isInvalid(failure?.status)
        ? (isInvalid(failure?.signal) ? 'no exit code' : `signal ${failure?.signal}`)
        : `exit ${failure?.status}`;

    return `${listenerProbeCommand(port)} — ${message} (${cause})`;
};

const killPortOnWin32 = (port: number) => {
    const output = execSync(`netstat -ano | findstr ":${port} "`, { encoding: 'utf-8' });
    const lines = output.trim().split('\n');
    const pids = new Set<string>();
    for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        // netstat columns: Proto  Local  Foreign  State  PID. Unlike
        // parseListenerPidsOnWin32 there is no LISTENING/local-address check here:
        // findstr already narrowed the rows to those containing ":<port> " anywhere,
        // and every PID column left is killed (PID 0, the "no owner" placeholder, is
        // skipped).
        const pid = parts[parts.length - 1];
        if (pid && /^\d+$/.test(pid) && pid !== '0') {
            pids.add(pid);
        }
    }
    for (const pid of pids) {
        try {
            execSync(`taskkill /PID ${pid} /F`, { encoding: 'utf-8' });
            console.log(`Killed process PID ${pid} on port ${port}`);
        } catch {
            // Process may have already exited
        }
    }
};

const killPortOnOtherOS = (port: number) => {
    // No `-sTCP:LISTEN` here (compare listenerProbeCommand): lsof lists every PID
    // holding any socket on the port, so clients are killed too.
    const output = execSync(`lsof -ti tcp:${port}`, { encoding: 'utf-8' });
    const pids = output.trim().split('\n').filter(Boolean);
    for (const pid of pids) {
        try {
            execSync(`kill -9 ${pid}`);
            console.log(`Killed process PID ${pid} on port ${port}`);
        } catch {
            // Process may have already exited
        }
    }
};
