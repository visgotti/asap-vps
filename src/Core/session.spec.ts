// How a session is opened, over a client whose far end is a stand-in: what is
// dialed, how often, what a login that never succeeds says, and what becomes
// of a connection that drops once it is up.

import { EventEmitter } from 'events';
import { NodeSSH } from 'node-ssh';
import { openSession } from './session';

const TO = { host: '203.0.113.7', port: 40022, username: 'ubuntu' };

describe('openSession', () => {
    afterEach(() => {
        jest.useRealTimers();
        jest.restoreAllMocks();
    });

    /** node-ssh's client as it is once its connection is up: nobody listens for that connection's errors. */
    function connecting() {
        const connections: Array<EventEmitter & { ended: number }> = [];
        const connect = jest.spyOn(NodeSSH.prototype, 'connect').mockImplementation(async function (this: NodeSSH) {
            const c = Object.assign(new EventEmitter(), { ended: 0, end: () => void c.ended++ });
            connections.push(c);
            this.connection = c as unknown as NodeSSH['connection'];
            return this;
        });
        return { connect, connections };
    }

    it('dials the login with its key, and answers an sshd that asks for more with nothing: the key is the only way in', async () => {
        const { connect } = connecting();
        const ssh = await openSession(TO, 'PEM', { maxRetries: 1, retryTimeout: 0 });
        expect([ssh instanceof NodeSSH, ssh.isConnected(), connect.mock.calls.length]).toEqual([true, true, 1]);
        const [config] = connect.mock.calls[0];
        expect(config).toEqual({ ...TO, privateKey: 'PEM', tryKeyboard: true, onKeyboardInteractive: expect.any(Function) });
        const answers: string[][] = [];
        config.onKeyboardInteractive!('', '', '', [{ prompt: 'Password: ', echo: false }], (a) => void answers.push(a));
        expect(answers).toEqual([[]]);
    });

    it('tries as often as it is told, that far apart, and is up with the first try that is taken', async () => {
        jest.useFakeTimers();
        const { connect } = connecting();
        connect.mockRejectedValueOnce(new Error('connect ECONNREFUSED')).mockRejectedValueOnce(new Error('connect ECONNREFUSED'));
        let up = false;
        const session = openSession(TO, 'PEM', { maxRetries: 5, retryTimeout: 10_000 }).then((ssh) => { up = ssh.isConnected(); });
        await jest.advanceTimersByTimeAsync(9_999);
        expect(connect).toHaveBeenCalledTimes(1);
        await jest.advanceTimersByTimeAsync(1);
        expect([connect.mock.calls.length, up]).toEqual([2, false]);
        await jest.advanceTimersByTimeAsync(10_000);
        await session;
        expect([connect.mock.calls.length, up]).toEqual([3, true]);
    });

    it('gives up at once after its last try: the error says which login, why and how often, and carries what the client threw', async () => {
        jest.useFakeTimers();
        const refused = new Error('All configured authentication methods failed');
        const connect = jest.spyOn(NodeSSH.prototype, 'connect').mockRejectedValue(refused);
        const once = await openSession(TO, 'PEM', { maxRetries: 1, retryTimeout: 10_000 }).catch((e) => e);
        expect([once.message, once.cause]).toEqual(['ubuntu@203.0.113.7:40022: All configured authentication methods failed (tried once)', refused]);
        const thrice = openSession(TO, 'PEM', { maxRetries: 3, retryTimeout: 10_000 }).catch((e) => e);
        // Two waits, not three.
        await jest.advanceTimersByTimeAsync(20_000);
        expect((await thrice).message).toBe('ubuntu@203.0.113.7:40022: All configured authentication methods failed (tried 3 times)');
        expect(connect).toHaveBeenCalledTimes(4);
    });

    it('a connection that drops once it is up ends the session: never an uncaught error that ends the process', async () => {
        const { connections } = connecting();
        const ssh = await openSession(TO, 'PEM', { maxRetries: 1, retryTimeout: 0 });
        const [c] = connections;
        expect(() => c.emit('error', Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT' }))).not.toThrow();
        expect([c.ended, ssh.isConnected()]).toEqual([1, false]);
        // Once more, after it was ended: still nothing thrown, nothing ended twice.
        expect(() => c.emit('error', new Error('read ECONNRESET'))).not.toThrow();
        expect(c.ended).toBe(1);
    });

    it('a late error of a connection the session has since replaced leaves the new one up', async () => {
        const { connections } = connecting();
        const ssh = await openSession(TO, 'PEM', { maxRetries: 1, retryTimeout: 0 });
        await ssh.connect({ host: TO.host, username: 'root', privateKey: 'PEM' });
        connections[0].emit('error', new Error('read ECONNRESET'));
        expect([connections.map((c) => c.ended), ssh.isConnected()]).toEqual([[0, 0], true]);
    });
});
