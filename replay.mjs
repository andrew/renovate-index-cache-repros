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
if (!['helm', 'rpm', 'crate', 'maven', 'sbt'].includes(kind) || !checkout) {
  throw new Error('Usage: node replay.mjs helm|rpm|crate|maven|sbt /path/to/renovate');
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

async function replayCrate() {
  const { CrateDatasource } = await load('modules/datasource/crate/index.ts');
  const registry = nock('https://index.crates.io');
  registry.get('/config.json').reply(200, { dl: 'https://static.crates.io/crates' });
  const requests = [];
  let currentVersion = '1.0.0';
  registry.persist().get('/de/mo/demo').reply(function () {
    const validator = this.req.headers['if-none-match'];
    const etag = '"' + currentVersion + '"';
    if (validator === etag) {
      requests.push([validator, 304]);
      return [304, ''];
    }
    requests.push([validator ?? 'unconditional', 200]);
    const body = JSON.stringify({ name: 'demo', vers: currentVersion, yanked: false });
    return [200, body, { etag }];
  });
  const config = { packageName: 'demo', registryUrl: 'sparse+https://index.crates.io/' };
  async function lookup() {
    memory.init();
    const result = await new CrateDatasource().getReleases(config);
    assert.equal(result.releases[0].version, currentVersion);
  }
  await lookup();
  await lookup();
  mock.timers.tick(31 * 60_000);
  await lookup();
  currentVersion = '1.1.0';
  mock.timers.tick(31 * 60_000);
  await lookup();
  console.log('Cargo sparse-index requests:', requests);
  assert.deepEqual(requests, [
    ['unconditional', 200],
    ['"1.0.0"', 304],
    ['"1.0.0"', 200],
  ]);
}

const mavenMetadata = '<metadata><versioning><versions><version>1.0</version></versions></versioning></metadata>';

async function replayMaven() {
  const { getPkgReleases } = await load('modules/datasource/index.ts');
  const { postprocessRelease } = await load('modules/datasource/postprocess-release.ts');
  const registryUrl = 'https://maven.example';
  const packageName = 'org.example:demo';
  const config = { datasource: 'maven', versioning: 'maven', packageName, registryUrl };
  const registry = nock(registryUrl);
  registry.get('/org/example/demo/maven-metadata.xml').reply(200, mavenMetadata);
  let present = false;
  const replies = [];
  registry.persist().get('/org/example/demo/1.0/demo-1.0.pom').reply(() => {
    const status = present ? 200 : 404;
    replies.push(status);
    return [status, present ? '<project/>' : ''];
  });
  const result = await getPkgReleases({ ...config, registryUrls: [registryUrl] });
  assert.equal(result.releases[0].version, '1.0');
  assert.equal(await postprocessRelease(config, result.releases[0]), null);
  console.log('POM responses during discovery and validation:', replies);
  assert.deepEqual(replies, [404]);
  memory.init();
  present = true;
  assert.equal((await postprocessRelease(config, { version: '1.0' })).version, '1.0');
  assert.deepEqual(replies, [404, 200]);
}

async function replaySbt() {
  const { getPkgReleases } = await load('modules/datasource/index.ts');
  const { postprocessRelease } = await load('modules/datasource/postprocess-release.ts');
  const registryUrl = 'https://sbt.example';
  const packageName = 'org.example:demo_2.13';
  const config = { datasource: 'sbt-package', versioning: 'ivy', packageName, registryUrl };
  const registry = nock(registryUrl);
  const requests = [];
  const metadataPath = '/org/example/demo_2.13/maven-metadata.xml';
  const pomPath = '/org/example/demo_2.13/1.0/demo_2.13-1.0.pom';
  registry.persist().get(/.*/).reply((path) => {
    requests.push(path);
    if (path === metadataPath) return [200, mavenMetadata];
    if (path === pomPath) return [200, '<project/>', { 'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT' }];
    return [404, ''];
  });
  for (let i = 0; i < 2; i++) {
    memory.init();
    const result = await getPkgReleases({ ...config, registryUrls: [registryUrl] });
    assert.equal(result.releases[0].version, '1.0');
  }
  console.log('Exact Scala coordinate, cold and warm requests:', requests);
  assert.deepEqual(requests, [metadataPath, pomPath]);
  const release = await postprocessRelease(config, { version: '1.0' });
  assert.equal(release.releaseTimestamp, '2025-01-01T00:00:00.000Z');
  assert.deepEqual(requests, [metadataPath, pomPath]);
}

try {
  if (kind === 'helm') await replayHelm();
  else if (kind === 'crate') await replayCrate();
  else if (kind === 'maven') await replayMaven();
  else if (kind === 'sbt') await replaySbt();
  else await replayRpm();
} finally {
  mock.timers.reset();
  await packages.cleanup({});
  await rm(cacheDir, { recursive: true, force: true });
}
