// How the library opens an SSH session: node-ssh's, dialed until the machine
// takes the login. RemoteMachine.connect is the one way in from outside.

import { NodeSSH } from 'node-ssh';
import type { SSHEndpoint, SSHRetryOptions } from '../types';
import { asyncTimeout } from './utils';

/** An open session, or, once every try is spent, the last one's error under the login it was for. */
export async function openSession(to: SSHEndpoint, privateKey: string, retry: SSHRetryOptions): Promise<NodeSSH> {
    const ssh = new NodeSSH();
    for (let tried = 1; ; tried++) {
        try {
            await ssh.connect({
                host: to.host,
                port: to.port,
                username: to.username,
                privateKey,
                // An sshd that asks for keyboard-interactive first is answered with nothing: the key is the only way in.
                tryKeyboard: true,
                onKeyboardInteractive: (_name, _instructions, _lang, _prompts, finish) => finish([]),
            });
            break;
        } catch (e) {
            if (tried >= retry.maxRetries) {
                const why = `${to.username}@${to.host}:${to.port}: ${(e as Error).message} (tried ${tried === 1 ? 'once' : `${tried} times`})`;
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
    return ssh;
}
