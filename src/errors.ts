// What asap-vps throws. Every initializer maps its provider's failures onto
// ProviderError and its subclasses, so a caller can tell "try another offer or
// region" (CapacityError) from "this account cannot create anything right now"
// (QuotaError) from "the key is wrong" (AuthError), whatever the provider.

import type { SSHHostKey } from './types';

export type ProviderErrorOptions = { status?: number, code?: string, retriable?: boolean, cause?: unknown };

export class ProviderError extends Error {
    /** The provider's id ('digitalocean', 'runpod', ...). */
    readonly provider: string;
    /** The HTTP status, when the provider answered. */
    readonly status?: number;
    /** The provider's own error code, when it has one. */
    readonly code?: string;
    /** Worth trying again as it is: a rate limit or a server error. */
    readonly retriable: boolean;
    readonly cause?: unknown;

    constructor(provider: string, message: string, o: ProviderErrorOptions = {}) {
        super(`${provider}: ${message}`);
        this.name = 'ProviderError';
        this.provider = provider;
        this.status = o.status;
        this.code = o.code;
        this.retriable = o.retriable ?? false;
        if (o.cause !== undefined) this.cause = o.cause;
    }
}

/** This offer or region has no capacity right now: try another. */
export class CapacityError extends ProviderError {
    constructor(provider: string, message: string, o: Omit<ProviderErrorOptions, 'retriable'> = {}) {
        super(provider, message, o);
        this.name = 'CapacityError';
    }
}

/** An account limit (server cap, GPU quota, balance): nothing will be created until it changes. */
export class QuotaError extends ProviderError {
    constructor(provider: string, message: string, o: Omit<ProviderErrorOptions, 'retriable'> = {}) {
        super(provider, message, o);
        this.name = 'QuotaError';
    }
}

export class AuthError extends ProviderError {
    constructor(provider: string, message: string, o: Omit<ProviderErrorOptions, 'retriable'> = {}) {
        super(provider, message, o);
        this.name = 'AuthError';
    }
}

export class NotFoundError extends ProviderError {
    constructor(provider: string, message: string, o: Omit<ProviderErrorOptions, 'retriable'> = {}) {
        super(provider, message, o);
        this.name = 'NotFoundError';
    }
}

/** The provider has no such operation, or cannot honor an option. */
export class NotSupportedError extends ProviderError {
    constructor(provider: string, what: string) {
        super(provider, `${what} is not supported`);
        this.name = 'NotSupportedError';
    }
}

/**
 * A command run on a machine (RemoteMachine.run, .sudo) that did not exit 0:
 * what was run, as whom and where, how it ended, and what it wrote. Its
 * message carries the command's own last word on why (the end of its stderr,
 * else of its stdout).
 */
export class RemoteCommandError extends Error {
    /** `<user>@<host>`: who ran it, where. */
    readonly login: string;
    /** The command as it was asked for (its environment and its input are left out: they may hold secrets). */
    readonly command: string;
    /** Its exit status; null when a signal ended it (`signal`), and when the session dropped before it ended (no `signal`): what became of it is unknown then. */
    readonly code: number | null;
    readonly signal?: string;
    readonly stdout: string;
    readonly stderr: string;

    constructor(login: string, command: string, result: { code: number | null, signal?: string | null, stdout: string, stderr: string }) {
        const said = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-3).join('\n');
        super(`${login}: \`${command}\` ${result.code !== null ? `exited ${result.code}` : result.signal ? `was ended by ${result.signal}` : 'had not ended when the session did'}${said ? `: ${said}` : ''}`);
        this.name = 'RemoteCommandError';
        this.login = login;
        this.command = command;
        this.code = result.code;
        if (result.signal) this.signal = result.signal;
        this.stdout = result.stdout;
        this.stderr = result.stderr;
    }
}

/**
 * A machine showed another host key than the one it was to show
 * (RemoteLogin.hostKey): another machine answers at the address, or this one
 * has a new key (a server installed anew, a container that makes one each time
 * it starts). It was refused before any login, so nothing was sent to it, and
 * it was not tried again. `seen` is the key to name from now on, once it is
 * known to be the machine's own.
 */
export class HostKeyError extends Error {
    /** `<user>@<host>:<port>`: the login that was not tried. */
    readonly login: string;
    /** The fingerprint of the key expected (`SHA256:...`). */
    readonly expected: string;
    /** The key the machine showed. */
    readonly seen: SSHHostKey;

    constructor(login: string, expected: Pick<SSHHostKey, 'fingerprint'> & Partial<SSHHostKey>, seen: SSHHostKey) {
        super(`${login}: its host key is ${seen.fingerprint} (${seen.type}), not ${expected.fingerprint}${expected.type ? ` (${expected.type})` : ''}, the one expected: `
            + 'another machine answers there, or this one has a new key (no login was tried)');
        this.name = 'HostKeyError';
        this.login = login;
        this.expected = expected.fingerprint;
        this.seen = seen;
    }
}

/** A request that got no answer, or not all of it (refused, reset, timed out, cut off): what it did is unknown. */
export class TransportError extends Error {
    readonly cause?: unknown;
    /**
     * Worth sending again as it is: true for a request that does no harm twice
     * (a read, an idempotent write); false for one that may have done its work
     * (a create whose answer was lost: sending it again could rent a second machine).
     */
    readonly retriable: boolean;

    constructor(message: string, cause?: unknown, retriable = true) {
        super(message);
        this.name = 'TransportError';
        this.retriable = retriable;
        if (cause !== undefined) this.cause = cause;
    }
}

/**
 * An error's message as another error of the same provider quotes it: without
 * that provider's own `<provider>: ` in front, which the quoting error says
 * once already. Any other error's message is quoted as it is.
 */
export function quotedMessage(e: unknown, provider: string): string {
    const message = e instanceof Error ? e.message : String(e);
    return message.startsWith(`${provider}: `) ? message.slice(provider.length + 2) : message;
}

/**
 * A failure safe to try again as it is: a read or idempotent request that got
 * no answer or a temporary error, or a rate limit (refused before anything was
 * done). Never a create that may have done its work.
 */
export function isRetriable(e: unknown): boolean {
    return (e instanceof TransportError || e instanceof ProviderError) && e.retriable;
}

/** What `work` resolved to, or null when it failed with NotFoundError: a read of something that may not exist. */
export async function nullIfNotFound<T>(work: Promise<T>): Promise<T | null> {
    try {
        return await work;
    } catch (e) {
        if (e instanceof NotFoundError) return null;
        throw e;
    }
}

/** true once `work` is done, false when it failed with NotFoundError: an idempotent delete of something that may be gone already. */
export async function falseIfNotFound(work: Promise<unknown>): Promise<boolean> {
    try {
        await work;
        return true;
    } catch (e) {
        if (e instanceof NotFoundError) return false;
        throw e;
    }
}
