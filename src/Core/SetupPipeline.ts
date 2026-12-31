import type { SetupPipelineOptions, SetupStep, SetupStepResult } from '../types';
import type { RemoteMachine } from './RemoteMachine';

/**
 * Named steps run in order on a machine, each one's outcome kept: what
 * ServerProvisioner runs on the server it rents, and what runs as well on any
 * machine there is a session to (`pipeline.execute(await RemoteMachine.connect(...))`).
 */
export class SetupPipeline {
    private readonly steps: Array<{ name: string, run: SetupStep }> = [];

    constructor(private readonly options: SetupPipelineOptions = {}) {}

    addStep(name: string, run: SetupStep): this {
        this.steps.push({ name, run });
        return this;
    }

    /** Runs the steps. A step that throws has failed: its result says why, and unless `stopOnFailure` is false it is the last. */
    async execute(machine: RemoteMachine): Promise<SetupStepResult[]> {
        const results: SetupStepResult[] = [];
        for (const { name, run } of this.steps) {
            this.options.onStepStart?.(name);
            let result: SetupStepResult;
            try {
                const out = await run(machine);
                const output = typeof out === 'object' ? out.stdout : out;
                result = { step: name, success: true, ...(output ? { output } : {}) };
            } catch (e) {
                result = { step: name, success: false, error: e instanceof Error ? e : new Error(String(e)) };
            }
            results.push(result);
            this.options.onStepComplete?.(result);
            if (!result.success && this.options.stopOnFailure !== false) break;
        }
        return results;
    }
}
