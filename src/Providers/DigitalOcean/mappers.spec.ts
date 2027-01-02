// DigitalOcean's records as asap-vps reads them, where they are sparse or say
// something unexpected: a field DigitalOcean leaves out is left out (or a
// stated default), never NaN or a crash, and a status word it adds later
// reads as 'unknown'.

import { sshKeyFingerprint } from '../../Core/utils';
import { testPublicKey } from '../../testing/fakes/util';
import { BLOCK_TAG, blockMount, BUNDLED_BILLING, countryOf, DIGITALOCEAN_BILLING, DIGITALOCEAN_ENUMS, mountTag, NFS_TAG, shareMount, toImage, toNfsVolume, toOffer, toServer, toSSHKey, toVolume, volumeMountPath } from './mappers';
import type { DigitalOceanDropletData, DigitalOceanImageData, DigitalOceanNfsShare, DigitalOceanSizeData, DigitalOceanVolumeData } from './types';

const size = (o: Partial<DigitalOceanSizeData> = {}) => ({ slug: 's-1vcpu-1gb', price_hourly: 0.00893, available: true, regions: ['nyc3'], vcpus: 1, memory: 1024, disk: 25, ...o }) as DigitalOceanSizeData;
const droplet = (o: Partial<DigitalOceanDropletData> = {}) => ({ id: 7, name: 'd', status: 'active', created_at: '2026-10-01T00:00:00Z', ...o }) as DigitalOceanDropletData;
const SHARE = '0b4c5b1e-6a0e-4c47-9c1a-0a1b2c3d4e5f';
const BLOCK = '5f1c2d3e-6a0e-4c47-9c1a-0a1b2c3d4e5f';

describe('DigitalOcean places', () => {
    it('the country of each datacenter it has (GET /v2/regions, 2026-10-12), by the letters its slug begins with; none for one it does not know', () => {
        const live = ['nyc1', 'sfo1', 'nyc2', 'ams2', 'sgp1', 'lon1', 'nyc3', 'ams3', 'fra1', 'tor1', 'sfo2', 'blr1', 'sfo3', 'syd1', 'atl1', 'ric1', 'mkc1', 'mem1'];
        expect(live.map(countryOf)).toEqual(['US', 'US', 'US', 'NL', 'SG', 'GB', 'US', 'NL', 'DE', 'CA', 'US', 'IN', 'US', 'AU', 'US', 'US', 'US', 'US']);
        expect(['xyz1', '', undefined, 'NYC1', '1nyc'].map(countryOf)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    });

    it('a city is its first datacenter open to new resources (Amsterdam ams3, ams2 being legacy; San Francisco sfo2), and each open datacenter its own', () => {
        expect(DIGITALOCEAN_ENUMS.regions).toMatchObject({
            us_new_york: 'nyc1', us_new_york_1: 'nyc1', us_new_york_2: 'nyc2', us_new_york_3: 'nyc3',
            us_san_francisco: 'sfo2', us_san_francisco_2: 'sfo2', us_san_francisco_3: 'sfo3',
            canada_toronto: 'tor1', canada_toronto_1: 'tor1', netherlands_amsterdam: 'ams3', netherlands_amsterdam_3: 'ams3',
            singapore: 'sgp1', uk_london_1: 'lon1', germany_frankfurt: 'fra1', india_bangalore_1: 'blr1', australia_sydney: 'syd1',
            us_atlanta_1: 'atl1', us_richmond_1: 'ric1', us_kansas_city_1: 'mkc1', us_memphis: 'mem1',
        });
        // 16 open datacenters in 13 cities; the two legacy ones have none.
        expect(Object.keys(DIGITALOCEAN_ENUMS.regions)).toHaveLength(16 + 13);
        expect(Object.values(DIGITALOCEAN_ENUMS.regions).filter((d) => d === 'ams2' || d === 'sfo1')).toEqual([]);
    });
});

describe('DigitalOcean sizes as offers', () => {
    it('a size that is not available, or names no regions, is in stock nowhere', () => {
        expect(toOffer(size({ available: false })).regions).toEqual([]);
        expect(toOffer(size({ regions: undefined })).regions).toEqual([]);
    });

    it('a GPU size\'s model is its gpu_info model, else its slug; its count 1 when unsaid; its memory per GPU, else the model\'s known size, else 0', () => {
        const h100x8 = toOffer(size({ slug: 'gpu-h100x8-640gb', gpu_info: { count: 8, vram: { amount: 640, unit: 'gib' }, model: 'nvidia_h100' } } as Partial<DigitalOceanSizeData>));
        expect(h100x8).toMatchObject({ gpu: 'H100', vendor: 'nvidia', gpuCount: 8, vramGb: 80, interruptible: false });
        const bySlug = toOffer(size({ slug: 'gpu-l40sx1-48gb', gpu_info: {} } as Partial<DigitalOceanSizeData>));
        expect(bySlug).toMatchObject({ gpu: 'L40S', gpuCount: 1, vramGb: 48 });
        const unknown = toOffer(size({ slug: 'gpu-acme-z9', gpu_info: { model: 'acme_z9' } } as Partial<DigitalOceanSizeData>));
        expect(unknown).toMatchObject({ gpuCount: 1, vramGb: 0 });
        expect(toOffer(size({ slug: 'gpu-mi300x1-192gb', gpu_info: { count: 1, model: 'amd_mi300x' } } as Partial<DigitalOceanSizeData>)).vendor).toBe('amd');
    });

    it('a bundled CPU plan is billed for 672 hours of a calendar month at most; a GPU size and a v5 one (g5-, s5-) for all of them, and a droplet of each as its offer', () => {
        // docs.digitalocean.com/products/droplets/details/pricing, read 2027-01-01.
        expect(DIGITALOCEAN_BILLING).toEqual({ incrementSeconds: 1, minimumSeconds: 60, minimumUsd: 0.01 });
        expect(BUNDLED_BILLING).toEqual({ incrementSeconds: 1, minimumSeconds: 60, minimumUsd: 0.01, monthlyCapSeconds: 2_419_200 });
        const bundled = ['s-1vcpu-1gb', 's-8vcpu-16gb-amd', 'c-2', 'c2-2vcpu-4gb', 'g-2vcpu-8gb', 'gd-2vcpu-8gb-intel', 'm-2vcpu-16gb', 'm3-2vcpu-16gb', 'm6-2vcpu-16gb', 'so-2vcpu-16gb', 'so1_5-2vcpu-16gb-intel'];
        const metered = ['gpu-4000adax1-20gb', 'gpu-h100x8-640gb', 'gpu-mi300x1-192gb', 'g5-2vcpu-8gb', 's5-1vcpu-2gb'];
        for (const [slugs, billing] of [[bundled, BUNDLED_BILLING], [metered, DIGITALOCEAN_BILLING]] as const) {
            for (const slug of slugs) expect([slug, toOffer(size({ slug })).billing, toServer(droplet({ size_slug: slug })).billing]).toEqual([slug, billing, billing]);
        }
        // One that does not say its size may have no cap: an estimate is then too high at the most, never too low.
        expect(toServer(droplet()).billing).toEqual(DIGITALOCEAN_BILLING);
    });
});

describe('DigitalOcean droplets', () => {
    it('a status DigitalOcean adds later is unknown; a date it garbles is no date', () => {
        expect(toServer(droplet({ status: 'migrating' as DigitalOceanDropletData['status'] }))).toMatchObject({ status: 'unknown', providerStatus: 'migrating' });
        expect(toServer(droplet({ created_at: 'today' }))).toMatchObject({ billingStartedAt: undefined, createdAt: undefined });
    });

    it('its size by size_slug, else its size object, whose gpu_info names its GPU', () => {
        const d = toServer(droplet({ size: { slug: 'gpu-l40sx1-48gb', price_hourly: 1.57, gpu_info: { count: 1, model: 'nvidia_l40s' } } } as Partial<DigitalOceanDropletData>));
        expect(d).toMatchObject({ offerId: 'gpu-l40sx1-48gb', gpu: 'L40S', gpuCount: 1, pricePerHour: 1.57 });
        expect(toServer(droplet()).gpu).toBeUndefined();
    });

    it('a GPU droplet that names neither its size nor its model has its GPU count, and no GPU name', () => {
        expect(toServer(droplet({ gpu_info: { count: 2 } } as Partial<DigitalOceanDropletData>))).toMatchObject({ gpu: undefined, gpuCount: 2, offerId: undefined });
    });

    it('mounts: the volumes attached to it, each where its tag says it is mounted (one attached later has none), and the shares its tags name; none is no mounts', () => {
        expect(toServer(droplet()).mounts).toBeUndefined();
        const tags = [mountTag(BLOCK_TAG, BLOCK, '/srv/data'), 'web', mountTag(NFS_TAG, SHARE, '/mnt/modèles')];
        expect(toServer(droplet({ volume_ids: ['v-2', BLOCK], tags }))).toMatchObject({
            mounts: [{ volumeId: 'v-2' }, { volumeId: BLOCK, path: '/srv/data' }, { volumeId: SHARE, path: '/mnt/modèles' }], tags: ['web'],
        });
        // Detached since: its tag is only a note of where it was.
        expect(toServer(droplet({ volume_ids: [], tags: tags.slice(0, 2) })).mounts).toBeUndefined();
    });

    it('a mount tag is the volume and its path in hex, as DigitalOcean takes tags; one that is not one of the library\'s names no mount', () => {
        expect(mountTag(NFS_TAG, SHARE, '/a')).toBe(`asap-vps-nfs:${SHARE}:2f61`);
        const s = toServer(droplet({ tags: [`asap-vps-nfs:${SHARE}:zz`, 'asap-vps-nfs:not-a-uuid:2f61', `asap-vps-nfs:${SHARE}:2f61`, 'asap-vps-nfs'] }));
        expect([s.mounts, s.tags]).toEqual([[{ volumeId: SHARE, path: '/a' }], ['asap-vps-nfs']]);
    });

    it('tags: none where DigitalOcean gives none', () => {
        expect([toServer(droplet()).tags, toServer(droplet({ tags: ['a', 'b:c'] })).tags]).toEqual([[], ['a', 'b:c']]);
    });
});

describe('DigitalOcean volumes, images and shares', () => {
    it('a volume attached to nothing is available; a date DigitalOcean garbles is no date', () => {
        const v = toVolume({ id: 'v-1', name: 'models', size_gigabytes: 10, created_at: 'never', tags: [] } as unknown as DigitalOceanVolumeData);
        expect(v).toMatchObject({ status: 'available', providerStatus: 'detached', serverIds: [], createdAt: undefined, mountPath: '/mnt/models' });
    });

    it('an image\'s status: NEW and pending are pending; another word is an error when DigitalOcean gives one, else unknown', () => {
        const image = (o: Partial<DigitalOceanImageData>) => toImage({ id: 1, name: 'i', created_at: '2026-10-01T00:00:00Z', ...o } as DigitalOceanImageData);
        expect(['NEW', 'pending', 'available', 'deleted'].map((status) => image({ status: status as DigitalOceanImageData['status'] }).status)).toEqual(['pending', 'pending', 'available', 'unknown']);
        expect(image({ status: 'deleted' as DigitalOceanImageData['status'], error_message: 'the file could not be read' }).status).toBe('error');
        // A droplet's snapshot list gives no status, no regions and no date that parses: a listed snapshot is ready.
        expect(image({ created_at: 'x' })).toMatchObject({ status: 'available', providerStatus: 'available', regions: [], createdAt: undefined });
    });

    it('a share\'s status DigitalOcean adds later is unknown; a date it garbles is no date', () => {
        const s = toNfsVolume({ id: SHARE, name: 'models', region: 'atl1', size_gib: 50, status: 'RESIZING', created_at: 'x' } as unknown as DigitalOceanNfsShare);
        expect(s).toMatchObject({ status: 'unknown', providerStatus: 'RESIZING', shared: true, mountPath: '/mnt/models', createdAt: undefined });
    });
});

describe('DigitalOcean volumes as a droplet mounts them', () => {
    it('a Block Storage volume by its device, at /mnt/<name> (dashes as underscores) unless told; a share from its host over NFS', () => {
        expect(['models', 'models-v2-a'].map(volumeMountPath)).toEqual(['/mnt/models', '/mnt/models_v2_a']);
        expect(blockMount({ name: 'models-v2' }, '/srv/models')).toEqual({
            source: '/dev/disk/by-id/scsi-0DO_Volume_models-v2', path: '/srv/models', type: 'auto', options: 'defaults,nofail,discard,noatime',
        });
        expect(shareMount({ host: '10.10.0.5', mount_path: '/2559851/abc' }, '/data')).toEqual({
            source: '10.10.0.5:/2559851/abc', path: '/data', type: 'nfs', options: '_netdev,nofail,nconnect=8,vers=4.1',
        });
    });
});

describe('DigitalOcean keys', () => {
    it('a key\'s id is a string, as every record\'s is; a key this parser does not read keeps DigitalOcean\'s own fingerprint', () => {
        const line = testPublicKey('laptop');
        expect(toSSHKey({ id: 512189, name: 'laptop', public_key: line, fingerprint: '3b:16' })).toEqual({
            provider: 'digitalocean', id: '512189', name: 'laptop', publicKey: line, fingerprint: sshKeyFingerprint(line),
        });
        expect(toSSHKey({ id: 1, name: 'odd', public_key: 'not a key', fingerprint: '3b:16' })).toMatchObject({ id: '1', fingerprint: '3b:16' });
    });
});
