// How the library opens an SSH session: node-ssh's, dialed until the machine
// takes the login, and held to the host key it is to show where that is known.
// RemoteMachine.connect is the one way in from outside.

import { NodeSSH } from 'node-ssh';
import { HostKeyError } from '../errors';
import type { SSHEndpoint, SSHHostKey, SSHRetryOptions } from '../types';
import { asyncTimeout, HOST_KEY_ALGORITHMS, hostKeyOf, readHostKey } from './utils';

/**
 * How a session finds out that its machine is gone: switched off, deleted, or
 * out of reach, since this computer slept or changed networks. Nothing says so
 * by itself, and a command would be waited for without end. So the machine is
 * asked every twenty seconds, whatever runs on it, and a session that had no
 * answer to three questions in a row ends with the next one: what runs on it
 * fails then, as it does when the connection drops.
 */
const KEEPALIVE = { keepaliveInterval: 20_000, keepaliveCountMax: 3 };

/** The host key algorithms a session asks for: those of the key it expects first, so that a machine with several keys shows that one. */
function algorithmsFor(type: keyof typeof HOST_KEY_ALGORITHMS) {
    return [...new Set([HOST_KEY_ALGORITHMS[type], ...Object.values(HOST_KEY_ALGORITHMS)].flat())];
}

/**
 * An open session and the host key the machine showed, or, once every try is
 * spent, the last one's error under the login it was for. With a host key
 * named (`expected`), a machine that shows another is refused before the login
 * and not tried again (HostKeyError): what it shows is no matter of time.
 */
export async function openSession(to: SSHEndpoint, privateKey: string, retry: SSHRetryOptions, expected?: SSHHostKey | string): Promise<{ ssh: NodeSSH, hostKey: SSHHostKey }> {
    const named = expected === undefined ? undefined : readHostKey(expected);
    const login = `${to.username}@${to.host}:${to.port}`;
    const ssh = new NodeSSH();
    const seen: { key?: SSHHostKey } = {};
    for (let tried = 1; ; tried++) {
        try {
            await ssh.connect({
                host: to.host,
                port: to.port,
                username: to.username,
                privateKey,
                ...KEEPALIVE,
                // An sshd that asks for keyboard-interactive first is answered with nothing: the key is the only way in.
                tryKeyboard: true,
                onKeyboardInteractive: (_name, _instructions, _lang, _prompts, finish) => finish([]),
                // Asked in every handshake, with the key the machine shows, before it is told who logs in. ssh2 then has it prove that the key is its own.
                hostVerifier: (key: Buffer) => {
                    seen.key = hostKeyOf(key);
                    return !named || seen.key.fingerprint === named.fingerprint;
                },
                ...(named?.type ? { algorithms: { serverHostKey: algorithmsFor(named.type) } } : {}),
            });
            break;
        } catch (e) {
            if (named && seen.key && seen.key.fingerprint !== named.fingerprint) throw new HostKeyError(login, named, seen.key);
            if (tried >= retry.maxRetries) {
                const why = `${login}: ${(e as Error).message} (tried ${tried === 1 ? 'once' : `${tried} times`})`;
                throw Object.assign(new Error(why), { cause: e });
            }
            await asyncTimeout(retry.retryTimeout);
        }
    }
    // node-ssh stops listening for the connection's errors once it is up, so one that drops later (a read that times
    // out, a reset) would be an uncaught exception that ends the process: it ends the session instead, and a command in
    // flight fails. A late error of a connection the session has since replaced ends nothing.
    const { connection } = ssh;
    connection?.on('error', () => {
        if (ssh.connection === connection) ssh.dispose();
    });
    return { ssh, hostKey: seen.key! };
}
