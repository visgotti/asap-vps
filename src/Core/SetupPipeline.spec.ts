// A pipeline's steps, run on a machine whose commands really run (in a
// directory of the test's): what each came to, and what a failure stops.

import { RemoteCommandError } from '../errors';
import { standInMachine, StandInMachine } from '../testing/ssh';
import type { SetupStepResult } from '../types';
import { SetupPipeline } from './SetupPipeline';

describe('SetupPipeline', () => {
    let box: StandInMachine;
    beforeEach(() => { box = standInMachine({ username: 'ubuntu', tools: { systemctl: '[ "$2" != broken ] || exit 5' } }); });
    afterEach(() => box.remove());

    it('runs the steps in order on the machine, and gives what each returned: a text, a command\'s output, or nothing', async () => {
        const results = await new SetupPipeline()
            .addStep('text', async () => 'as it is')
            .addStep('command', (m) => m.run('echo first; echo second'))
            .addStep('silent', (m) => m.sudo('systemctl restart app'))
            .addStep('nothing', async (m) => m.writeFile('done.txt', 'yes'))
            .addStep('who', async (m) => m.login)
            .execute(box.machine);
        expect(results).toEqual([
            { step: 'text', success: true, output: 'as it is' },
            { step: 'command', success: true, output: 'first\nsecond' },
            { step: 'silent', success: true },
            { step: 'nothing', success: true },
            { step: 'who', success: true, output: 'ubuntu@198.51.100.7' },
        ]);
        expect([box.calls(), await box.machine.readFile('done.txt')]).toEqual([['root: systemctl restart app'], 'yes']);
    });

    it('a command that fails without a word fails its step, and the steps after it do not run', async () => {
        const results = await new SetupPipeline()
            .addStep('restart', async (m) => {
                await m.sudo('systemctl restart broken');
                return 'restarted';
            })
            .addStep('after', (m) => m.sudo('systemctl restart app'))
            .execute(box.machine);
        expect(results).toEqual([{ step: 'restart', success: false, error: expect.any(RemoteCommandError) }]);
        const { error } = results[0];
        expect([(error as RemoteCommandError).code, error!.message]).toEqual([5, 'ubuntu@198.51.100.7: `systemctl restart broken` exited 5']);
        expect(box.calls()).toEqual(['root: systemctl restart broken']);
    });

    it('with stopOnFailure false the steps after a failure run all the same, and the failure is still one', async () => {
        const results = await new SetupPipeline({ stopOnFailure: false })
            .addStep('bad', (m) => m.run('exit 3'))
            .addStep('good', (m) => m.run('echo on'))
            .execute(box.machine);
        expect(results.map((r) => [r.step, r.success, r.output])).toEqual([['bad', false, undefined], ['good', true, 'on']]);
    });

    it('a step that throws anything, at once or later, has failed with it: the pipeline does not throw', async () => {
        const thrown = [new Error('no such app'), 'a string'];
        const pipeline = new SetupPipeline({ stopOnFailure: false })
            .addStep('at once', () => { throw thrown[0]; })
            .addStep('a string', async () => { throw thrown[1]; });
        const [first, second] = await pipeline.execute(box.machine);
        expect([first.error, second.error?.message]).toEqual([thrown[0], 'a string']);
    });

    it('says when each step begins and what it came to, in order, a failure and a callback-only options object included', async () => {
        const told: Array<string | SetupStepResult> = [];
        const options = { onStepStart: (s: string) => void told.push(s), onStepComplete: (r: SetupStepResult) => void told.push(r) };
        const results = await new SetupPipeline(options)
            .addStep('a', async () => 'one')
            .addStep('b', (m) => m.run('false'))
            .addStep('c', async () => 'never')
            .execute(box.machine);
        // Options that do not say stop at a failure like none at all.
        expect(results.map((r) => r.step)).toEqual(['a', 'b']);
        expect(told).toEqual(['a', results[0], 'b', results[1]]);
    });

    it('with no steps there is nothing to run: no results, and nothing is sent', async () => {
        expect([await new SetupPipeline().execute(box.machine), box.calls()]).toEqual([[], []]);
    });
});
