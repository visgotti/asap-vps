// SSH key formats, in-process: what createSSHKeyPair makes and how every
// provider's keys are read and fingerprinted. Held by answers recorded from
// ssh-keygen and by the wire format itself, so the suite proves them without
// ssh-keygen; where it is installed, it is asked too.

import { execFileSync } from 'child_process';
import { createPrivateKey, createPublicKey, createSecretKey, generateKeyPairSync, KeyObject } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { testPublicKey } from '../../testing/fakes/util';
import { createSSHKeyPair, findSSHKey, hostKeyOf, parseSSHPublicKey, readHostKey, sshKeyFingerprint, sshKeyMatches, toOpenSSHPublicKey } from './ssh';

/** What ssh-keygen prints for `args` over `files` (written to a temp dir, mode 0600); null where it is not installed. */
function keygen(files: Record<string, string>, args: (dir: string) => string[]): string | null {
    const dir = mkdtempSync(join(tmpdir(), 'asap-vps-key-'));
    try {
        for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { mode: 0o600 });
        return execFileSync('ssh-keygen', args(dir), { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * Public keys and what ssh-keygen (OpenSSH 9.6) says of each, recorded: its
 * key line (`ssh-keygen -i -m PKCS8`; the Ed25519 one is ssh-keygen's own key)
 * and its fingerprints (`-lf`, `-E md5 -lf`). The RSA modulus has its top bit
 * set, as every 2048-bit one has: its mpint is led by a zero byte.
 */
const RECORDED = [
    {
        type: 'ssh-rsa',
        spki: [
            '-----BEGIN PUBLIC KEY-----',
            'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAy0uLIZhLtJVxWbDmwxRx',
            'FgdGzSh5dub7aZUoD0L5Tm30SXsyCZtbohuutNfBlT2bg5Fryuf6bZlAg8SN8nDt',
            'wW7BT3bRtrNnyM9/Z+VdyQoX2EkrJjtIgb6bjWCwu3XNINAwB4g96u608wLNxvx6',
            'r6Q3drEjsKAifAED1hqvZ/pySJS3nmvHLb920Pq++vGCAHUFEiYrbysNHhXkn7jt',
            'iX49je/LgWMOxcv9KrM9Skm/24sx3JhWpW5gnWrhV9TAqH9Ra5h2AqfJdNA8pQRq',
            'b7c/hw/wmYHL5eMa2gY0IzvVnWtQaGZ/2yISnWYNo49yAW0epHz0jify2sPKgYmd',
            'qwIDAQAB',
            '-----END PUBLIC KEY-----',
        ].join('\n'),
        line: 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDLS4shmEu0lXFZsObDFHEWB0bNKHl25vtplSgPQvlObfRJezIJm1uiG66018GVPZuDkWvK5/ptmUCDxI3ycO3BbsFPdtG2s2fIz39n5V3JChfYSSsmO0iBvpuNYLC7dc0g0DAHiD3q7rTzAs3G/HqvpDd2sSOwoCJ8AQPWGq9n+nJIlLeea8ctv3bQ+r768YIAdQUSJitvKw0eFeSfuO2Jfj2N78uBYw7Fy/0qsz1KSb/bizHcmFalbmCdauFX1MCof1FrmHYCp8l00DylBGpvtz+HD/CZgcvl4xraBjQjO9Wda1BoZn/bIhKdZg2jj3IBbR6kfPSOJ/Law8qBiZ2r',
        sha256: 'SHA256:rvamp22GSwtrULePfV7/r1eYqVUe38GDjfLY1dvSKZM',
        md5: '32:36:6f:a6:3f:44:19:e7:5f:42:5a:1f:1f:4f:67:c1',
    },
    {
        type: 'ssh-ed25519',
        spki: ['-----BEGIN PUBLIC KEY-----', 'MCowBQYDK2VwAyEA8Q/ClC9WMgyTaRimFdsAaGKIw53d7OpK4Ch2K7ULoSo=', '-----END PUBLIC KEY-----'].join('\n'),
        line: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPEPwpQvVjIMk2kYphXbAGhiiMOd3ezqSuAodiu1C6Eq',
        sha256: 'SHA256:RwFhXYP0Izk5bjP4Tmcsp4o/mryr8SkNFyKzssPmnQI',
        md5: 'c2:87:fd:ae:4b:22:b7:e0:97:c4:e4:af:87:b0:75:ba',
    },
];

/** The fields of an SSH wire blob (RFC 4251 strings: a uint32 length, then the bytes), in hex. */
function wireFields(blob: Buffer): string[] {
    const fields: string[] = [];
    for (let at = 0; at < blob.length;) {
        const length = blob.readUInt32BE(at);
        fields.push(blob.subarray(at + 4, at + 4 + length).toString('hex'));
        at += 4 + length;
    }
    return fields;
}

describe('SSH keys', () => {
    it('writes a public key\'s line, and fingerprints it, as ssh-keygen does: its recorded answers, with no ssh-keygen here', () => {
        for (const k of RECORDED) {
            expect([k.type, toOpenSSHPublicKey(createPublicKey(k.spki))]).toEqual([k.type, k.line]);
            expect([k.type, sshKeyFingerprint(k.line)]).toEqual([k.type, k.sha256]);
            expect([k.type, sshKeyFingerprint(k.line, 'md5')]).toEqual([k.type, k.md5]);
            expect(parseSSHPublicKey(`${k.line} me@host`)).toMatchObject({ type: k.type, comment: 'me@host' });
        }
    });

    it('parses a key line and fingerprints it as ssh-keygen does: SHA256, and the MD5 form DigitalOcean shows', () => {
        const line = testPublicKey('me@host');
        expect(parseSSHPublicKey(line)).toMatchObject({ type: 'ssh-ed25519', comment: 'me@host' });
        expect(() => parseSSHPublicKey('not a key')).toThrow(/not an OpenSSH public key/);
        expect(sshKeyFingerprint(line)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
        expect(sshKeyFingerprint(line, 'md5')).toMatch(/^([0-9a-f]{2}:){15}[0-9a-f]{2}$/);
        const sha = keygen({ 'k.pub': `${line}\n` }, (d) => ['-lf', join(d, 'k.pub')]);
        const md5 = keygen({ 'k.pub': `${line}\n` }, (d) => ['-E', 'md5', '-lf', join(d, 'k.pub')]);
        if (sha === null || md5 === null) return; // no ssh-keygen here: the formats above still hold
        expect(sha.split(' ')[1]).toBe(sshKeyFingerprint(line));
        expect(md5.split(' ')[1]).toBe(`MD5:${sshKeyFingerprint(line, 'md5')}`);
    });

    it('makes the RSA pair ssh-keygen -m PEM -t rsa -b 2048 makes, in-process', async () => {
        const { publicKey, privateKey } = await createSSHKeyPair('me@host');
        expect(privateKey).toMatch(/^-----BEGIN RSA PRIVATE KEY-----\n[\s\S]+\n-----END RSA PRIVATE KEY-----\n?$/);
        expect(createPrivateKey(privateKey).asymmetricKeyDetails?.modulusLength).toBe(2048);
        expect(parseSSHPublicKey(publicKey)).toMatchObject({ type: 'ssh-rsa', comment: 'me@host' });
        // The line is the private key's own public key.
        expect(toOpenSSHPublicKey(createPublicKey(privateKey), 'me@host')).toBe(publicKey);
        // On the wire: the type, then the key's own exponent and modulus as mpints (the modulus led by a zero byte: its top bit is set).
        const modulus = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).n as string, 'base64url');
        expect(modulus[0] & 0x80).toBe(0x80);
        expect(wireFields(Buffer.from(publicKey.split(' ')[1], 'base64'))).toEqual([Buffer.from('ssh-rsa').toString('hex'), '010001', `00${modulus.toString('hex')}`]);
        // And ssh-keygen derives the same line from the private key.
        const derived = keygen({ id: privateKey }, (d) => ['-y', '-f', join(d, 'id')]);
        if (derived !== null) expect(derived.trim().split(' ').slice(0, 2)).toEqual(publicKey.split(' ').slice(0, 2));
        // Every pair is new.
        expect((await createSSHKeyPair()).publicKey).not.toBe(publicKey);
    });

    it('writes an Ed25519 line as OpenSSH does, and refuses, naming it, a key type it has no line for', () => {
        const line = toOpenSSHPublicKey(generateKeyPairSync('ed25519').publicKey);
        expect(parseSSHPublicKey(line)).toMatchObject({ type: 'ssh-ed25519', comment: '' });
        // string "ssh-ed25519", then string(the 32-byte key).
        expect(Buffer.from(parseSSHPublicKey(line).blob, 'base64')).toHaveLength(4 + 11 + 4 + 32);
        const refused = (key: KeyObject) => () => toOpenSSHPublicKey(key);
        expect(refused(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)).toThrow(/^no OpenSSH public key form for a EC P-256 key$/);
        // Ed25519's family, but not Ed25519: no ssh-ed25519 line.
        expect(refused(generateKeyPairSync('ed448').publicKey)).toThrow(/^no OpenSSH public key form for a OKP Ed448 key$/);
        expect(refused(generateKeyPairSync('x25519').publicKey)).toThrow(/^no OpenSSH public key form for a OKP X25519 key$/);
        // A secret key has no curve to name.
        expect(refused(createSecretKey(Buffer.alloc(32)))).toThrow(/^no OpenSSH public key form for a oct key$/);
    });

    it('finds an account\'s registration of a key by fingerprint, whatever its name or comment', () => {
        const line = testPublicKey('laptop');
        const keys = [{ id: 1, fingerprint: sshKeyFingerprint(testPublicKey()) }, { id: 2, fingerprint: sshKeyFingerprint(line) }];
        expect(findSSHKey(keys, line.replace('laptop', 'renamed'))?.id).toBe(2);
        expect(findSSHKey(keys, testPublicKey())).toBeUndefined();
    });

    it('sshKeyMatches names a key by its id, its name, either fingerprint or its line whatever the comment, and by nothing else', () => {
        const [rsa, ed] = RECORDED;
        const key = { provider: 'p', id: '42', name: 'laptop', publicKey: `${ed.line} me@host`, fingerprint: ed.sha256 };
        for (const ref of ['42', ' laptop ', ed.sha256, ed.md5, ed.line, `${ed.line} renamed@box`]) expect([ref, sshKeyMatches(key, ref)]).toEqual([ref, true]);
        // Another key's line or fingerprints, another name, and a reference that is no key line at all.
        for (const ref of [rsa.line, rsa.sha256, rsa.md5, 'desktop', 'not a key']) expect([ref, sshKeyMatches(key, ref)]).toEqual([ref, false]);
        // A key it cannot read is named by its id and its name alone.
        const unreadable = { provider: 'p', id: '7', name: 'odd', publicKey: 'x509v3-sign-rsa AAAA', fingerprint: '' };
        expect([sshKeyMatches(unreadable, 'odd'), sshKeyMatches(unreadable, 'x509v3-sign-rsa AAAA'), sshKeyMatches(unreadable, '')]).toEqual([true, false, false]);
    });

    it('reads the host key a machine shows, its key as it goes over the wire, as ssh-keygen would print it', () => {
        for (const k of RECORDED) expect(hostKeyOf(Buffer.from(k.line.split(' ')[1], 'base64'))).toEqual({ type: k.type, fingerprint: k.sha256, publicKey: k.line });
    });

    it('a host key is named as a session reported it, by its SHA256 fingerprint or by its public key line, which alone says its type; anything else is refused, and says what names one', () => {
        for (const k of RECORDED) {
            const whole = { type: k.type, fingerprint: k.sha256 };
            for (const ref of [hostKeyOf(Buffer.from(k.line.split(' ')[1], 'base64')), k.line, ` ${k.line} root@web-1\n`]) expect([ref, readHostKey(ref)]).toEqual([ref, whole]);
            // Padded, as some tools print a fingerprint, it is the same one.
            for (const ref of [k.sha256, `${k.sha256}=`, ` ${k.sha256}\n`]) expect([ref, readHostKey(ref)]).toEqual([ref, { fingerprint: k.sha256 }]);
        }
        const [rsa, ed] = RECORDED;
        for (const bad of [
            '', 'web-1', ed.md5, `MD5:${ed.md5}`, ed.sha256.slice('SHA256:'.length), ed.sha256.slice(0, -1), `203.0.113.7 ${ed.line}`,
            // A type and another's key, and a key cut short before it says its type.
            ed.line.replace('ssh-ed25519', 'ssh-rsa'), 'ssh-ed25519 AAAA',
            // No machine shows one of these as its own in a session this opens: a certificate, a security key's, DSA.
            ed.line.replace('ssh-ed25519', 'ssh-ed25519-cert-v01@openssh.com'), ed.line.replace('ssh-ed25519', 'sk-ssh-ed25519@openssh.com'), rsa.line.replace('ssh-rsa', 'ssh-dss'),
        ]) {
            expect(() => readHostKey(bad)).toThrow(new Error(`bad host key ${JSON.stringify(bad.slice(0, 60))}: name it by its SHA256 fingerprint (SHA256:...) or its public key line (ssh-ed25519 AAAA...)`));
        }
        // What the compiler did not see: none at all (a column that is null), and a record that is none.
        for (const bad of [null, {}, 5]) expect(() => readHostKey(bad as never)).toThrow(/^bad host key /);
    });
});
