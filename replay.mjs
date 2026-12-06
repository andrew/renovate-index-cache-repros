import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { mock } from 'node:test';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [kind, checkout] = process.argv.slice(2);
if (!['helm', 'rpm'].includes(kind) || !checkout) {
  throw new Error('Usage: node replay.mjs helm|rpm /path/to/renovate');
}
const root = resolve(checkout);
const load = (path) => import(pathToFileURL(join(root, 'lib', path)));
const { GlobalConfig } = await load('config/global.ts');
const memory = await load('util/cache/memory/index.ts');
const packages = await load('util/cache/package/index.ts');
const nock = createRequire(join(root, 'package.json'))('nock');
nock.disableNetConnect();
const cacheDir = await mkdtemp(join(tmpdir(), 'renovate-index-'));
GlobalConfig.set({ cacheDir });
memory.init();
await packages.init({ cacheDir });
mock.timers.enable({ apis: ['Date'], now: Date.now() });
async function replayHelm() {
  const { HelmDatasource } = await load('modules/datasource/helm/index.ts');
  const base = 'https://charts.helm.sh';
  const yaml =
    'entries:\n  demo:\n    - version: 1.0.0\n      urls: [demo.tgz]\n';
  const helmRequests = [];
  nock(base)
    .persist()
    .get('/stable/index.yaml')
    .reply(function () {
      const validator = this.req.headers['if-none-match'];
      helmRequests.push(validator ?? 'unconditional');
      return validator ? [304, ''] : [200, yaml, { etag: '"one"' }];
    });
  const lookupHelm = () =>
    new HelmDatasource().getReleases({
      registryUrl: base + '/stable',
      packageName: 'demo',
    });
  assert.equal((await lookupHelm()).releases[0].version, '1.0.0');
  memory.init();
  assert.equal((await lookupHelm()).releases[0].version, '1.0.0');
  assert.equal(helmRequests.length, 1);
  mock.timers.tick(31 * 60 * 1000);
  memory.init();
  assert.equal((await lookupHelm()).releases[0].version, '1.0.0');
  console.log(
    'Helm initial lookup, same disk cache before expiry, then 31 minutes: ',
    helmRequests,
  );
  assert.deepEqual(helmRequests, ['unconditional', '"one"']);
}

async function replayRpm() {
  const { RpmDatasource } = await load('modules/datasource/rpm/index.ts');
  const rpmRepo = 'https://rpm.example';
  const body = gzipSync(
    '<metadata>' +
      ['one', 'two']
        .map(
          (n) =>
            '<package type="rpm"><name>' +
            n +
            '</name><version ver="1" rel="1"/></package>',
        )
        .join('') +
      '</metadata>',
  );
  const digest = createHash('sha256').update(body).digest('hex');
  const file = 'repodata/' + digest + '-primary.xml.gz';
  const requests = [];
  nock(rpmRepo)
    .get('/repodata/repomd.xml')
    .reply(() => {
      requests.push('GET repomd.xml');
      return [
        200,
        '<repomd><data type="primary"><checksum type="sha256">' +
          digest +
          '</checksum><location href="' +
          file +
          '"/></data></repomd>',
      ];
    });
  nock(rpmRepo)
    .persist()
    .get('/' + file)
    .reply(() => {
      requests.push('GET primary');
      return [200, body, { 'content-type': 'application/gzip' }];
    });
  nock(rpmRepo)
    .head('/' + file)
    .reply(() => {
      requests.push('HEAD primary');
      return [405, ''];
    });
  const rpm = new RpmDatasource();
  for (const packageName of ['one', 'two']) {
    const result = await rpm.getReleases({
      registryUrl: rpmRepo + '/repodata/',
      packageName,
    });
    assert.equal(result.releases[0].version, '1-1');
  }
  console.log('RPM two package lookups: ', requests);
  assert.deepEqual(requests, ['GET repomd.xml', 'GET primary']);
}

try {
  if (kind === 'helm') await replayHelm();
  else await replayRpm();
} finally {
  mock.timers.reset();
  await packages.cleanup({});
  await rm(cacheDir, { recursive: true, force: true });
}
