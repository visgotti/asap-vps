import type { Capable, ComputeTraits, ICompute, ISSHKeys, SSHKeyTraits } from '../capabilities';
import { ProviderError } from '../errors';
import type { CreateServerOptions, PlatformTypes, Server, SetupPipelineOptions, SetupStepResult, SSHHostKey, SSHKey, SSHKeyPair, SSHRetryOptions, WaitOptions } from '../types';
import { ConnectedMachine, RemoteLogin, RemoteMachine } from './RemoteMachine';
import { SetupPipeline } from './SetupPipeline';
import { createSSHKeyPair } from './utils';

/** What a provisioner sets up servers on: any provider that rents servers, VMs or containers, and registers SSH keys (the compute and sshKeys capabilities). */
export type ProvisionTarget<T extends PlatformTypes = PlatformTypes> = ICompute<T> & ISSHKeys<T> & Capable & {
    readonly capabilities: { readonly compute: Readonly<ComputeTraits>, readonly sshKeys: Readonly<SSHKeyTraits> },
};

/**
 * A provision that failed after it made a server, and left that server: kept
 * (deleteOnFailure false) or not verified deleted (its delete failed, or the
 * server outlasted the wait). It may bill. `server` says which it is,
 * `sshKeyData` logs in to it, and `cause` is what failed. A provision that
 * failed and left nothing (no server made, or it is verified gone) throws its
 * failure as it is: a CapacityError stays one, for the next offer to be tried.
 */
export class ProvisionError extends Error {
    readonly server: Server;
    readonly sshKeyData: SSHKeyPair;
    /** The host key the server showed (RemoteLogin.hostKey), where it was logged in to. */
    readonly hostKey?: SSHHostKey;
    /** What each step came to, as far as the setup got: empty when it never began. */
    readonly setupResults: SetupStepResult[];
    /** The key at the provider, when it is kept for the server (cleanupProviderKey false, as on success). */
    readonly providerKey?: SSHKey;
    /** true: kept on purpose (deleteOnFailure false); false: its delete did not verify it gone. */
    readonly kept: boolean;
    /** Why the delete did not verify it gone; undefined when kept. */
    readonly cleanupError?: unknown;
    readonly cause: unknown;

    constructor(cause: unknown, o: Pick<ProvisionError, 'server' | 'sshKeyData' | 'hostKey' | 'setupResults' | 'kept' | 'cleanupError' | 'providerKey'>) {
        const why = (cause as Error)?.message ?? String(cause);
        super(o.kept
            ? `${why} (server ${o.server.id} is kept, as deleteOnFailure is false: the error's sshKeyData logs in to it)`
            : `${why}; and server ${o.server.id} is not verified deleted (${(o.cleanupError as Error)?.message ?? String(o.cleanupError)}): it may still bill`);
        this.name = 'ProvisionError';
        this.server = o.server;
        this.sshKeyData = o.sshKeyData;
        this.setupResults = o.setupResults;
        this.kept = o.kept;
        this.cause = cause;
        if (o.hostKey) this.hostKey = o.hostKey;
        if (o.cleanupError !== undefined) this.cleanupError = o.cleanupError;
        if (o.providerKey) this.providerKey = o.providerKey;
    }
}

/** What a provision made: the server (running, with its ssh endpoint), its key pair and the setup's results. */
export type ProvisionResult<T extends PlatformTypes = PlatformTypes> = {
    server: Server<T>,
    sshKeyData: SSHKeyPair,
    /** The host key the server showed: what to name when it is logged in to again (RemoteLogin.hostKey). */
    hostKey: SSHHostKey,
    setupResults: SetupStepResult[],
    /** The key at the provider, when it was kept (cleanupProviderKey false). */
    providerKey?: SSHKey<T>,
}

export type ProvisionOptions<T extends PlatformTypes = PlatformTypes> = {
    /** What to rent. The provisioner authorizes its own key, so no sshKeys. */
    serverOptions: Omit<CreateServerOptions<T>, 'sshKeys'>,
    sshKeyName?: string,
    /** The host key the server must show (RemoteLogin.hostKey): for one whose user data, or whose image, gives it a key you know. */
    hostKey?: RemoteLogin['hostKey'],
    pipelineOptions?: SetupPipelineOptions,
    /**
     * Delete the key it registered at the provider once the setup is done.
     * Default: true, except where `capabilities.sshKeys.scope` is 'account'
     * (Scaleway), since there the provider applies its keys at every boot and
     * deleting this one locks the server out at its next reboot or power-on: the
     * key is kept, and comes back as `providerKey` for the caller to delete once
     * it has deleted the server (meanwhile it is authorized on every server of
     * the account's Project that boots). An explicit value always wins.
     */
    cleanupProviderKey?: boolean,
    /** How often to try the first login (default 12 tries, 10 s apart). */
    sshRetry?: SSHRetryOptions,
    /**
     * How long the server may take to run, and to be deleted again when the
     * provision fails (waitUntilRunning's and deleteServer's defaults otherwise).
     */
    wait?: WaitOptions,
    /**
     * Delete the server, verified gone, when anything after its create fails,
     * a setup step included (default true: nothing a failed provision made goes
     * on billing). A server it could not verify gone, or one kept as this is
     * false, comes back in a ProvisionError: nothing is left unreported.
     */
    deleteOnFailure?: boolean,
}

/**
 * Rents a server, waits until it runs, logs in, and runs a SetupPipeline on
 * it: the same run for a VPS, a GPU VM and a container, on any provider that
 * can rent one and register a key (a container's SSH server is the library's:
 * its `serverOptions` name an image by the library's enums, or a container's `command`).
 * It resolves when every step did its work, and throws otherwise. A step that
 * needs what a container has none of (an init system, a firewall) fails as it
 * would on any machine without it. A fresh key pair is made for each run and
 * authorized on the server alone (`sshKeys`).
 */
export class ServerProvisioner<T extends PlatformTypes = PlatformTypes> {
    constructor(private readonly provider: ProvisionTarget<T>) {}

    async provision(
        options: ProvisionOptions<T>,
        configurePipeline: (pipeline: SetupPipeline, server: Server<T>) => void | Promise<void>,
    ): Promise<ProvisionResult<T>> {
        const p = this.provider;
        const {
            sshKeyName = `provision-${Date.now()}`,
            deleteOnFailure = true,
            cleanupProviderKey = p.capabilities.sshKeys.scope !== 'account',
            sshRetry = { maxRetries: 12, retryTimeout: 10_000 },
        } = options;

        const sshKeyData = await createSSHKeyPair();
        const key = await p.addSSHKey(sshKeyData.publicKey, sshKeyName);
        let server: Server<T> | undefined;
        let machine: ConnectedMachine | undefined;
        let setupResults: SetupStepResult[] = [];
        // The key goes, unless a server it logs in to is left for the caller (made, or kept), where cleanupProviderKey says.
        let keepKey = false;
        try {
            server = await p.createServer({ ...options.serverOptions, sshKeys: [key] } as CreateServerOptions<T>);
            server = await p.waitUntilRunning(server, options.wait);
            machine = await RemoteMachine.connect(server, { privateKey: sshKeyData.privateKey, hostKey: options.hostKey, retry: sshRetry });
            const pipeline = new SetupPipeline(options.pipelineOptions);
            await configurePipeline(pipeline, server);
            setupResults = await pipeline.execute(machine);
            const failed = setupResults.find((r) => !r.success);
            if (failed) throw new ProviderError(p.id, `setup step "${failed.step}" failed: ${failed.error?.message}`, { cause: failed.error });
            keepKey = !cleanupProviderKey;
            return { server, sshKeyData, hostKey: machine.hostKey, setupResults, ...(keepKey ? { providerKey: key } : {}) };
        } catch (e) {
            if (!server) throw e;
            let cleanupError: unknown;
            if (deleteOnFailure) {
                const gone = await p.deleteServer(server, options.wait).then(() => true, (x) => {
                    cleanupError = x;
                    return false;
                });
                // Verified gone: nothing is left of this provision but its failure.
                if (gone) throw e;
            }
            keepKey = !cleanupProviderKey;
            throw new ProvisionError(e, { server, sshKeyData, hostKey: machine?.hostKey, setupResults, kept: !deleteOnFailure, cleanupError, ...(keepKey ? { providerKey: key } : {}) });
        } finally {
            await machine?.close();
            if (!keepKey) await p.deleteSSHKey(key).catch(() => undefined);
        }
    }
}
