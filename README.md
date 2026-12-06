# Repeated registry index downloads in Renovate

These replays run Renovate's Helm and RPM datasources against local HTTP fixtures. Each checks the package versions returned and prints the registry requests. Use the Node.js and pnpm versions supported by the Renovate checkout.

```sh
git clone https://github.com/renovatebot/renovate.git ../renovate
git -C ../renovate checkout --detach 7d7a443598f53a4695f8f0acbcf489196320e395
(cd ../renovate && pnpm install --frozen-lockfile)
```

## Helm

Run `node replay.mjs helm ../renovate`. The registry returns an index with an ETag. A second lookup uses the disk cache, then the replay advances the clock by 31 minutes and clears the in-memory cache again.

At the pinned commit, the next lookup requests the full index. The assertion expects the saved ETag in `If-None-Match`, which lets the registry return HTTP 304 and the datasource reuse the chart version already on disk.

## RPM

Run `node replay.mjs rpm ../renovate`. Two packages share one compressed primary index. Its filename includes the SHA-256 checksum advertised in `repomd.xml`, and the registry returns HTTP 405 for `HEAD`.

At the pinned commit, the first lookup downloads the manifest and the primary archive. The second lookup sends `HEAD` and downloads the archive again. The assertion expects the first two downloads to cover both lookups.
