# Repeated registry index downloads in Renovate

These replays run Renovate's Helm, RPM, Cargo, Maven and sbt lookups against local HTTP fixtures. Each checks the package versions returned and prints the registry requests. Use the Node.js and pnpm versions supported by the Renovate checkout.

```sh
git clone https://github.com/renovatebot/renovate.git ../renovate
git -C ../renovate checkout --detach 7d7a443598f53a4695f8f0acbcf489196320e395
(cd ../renovate && pnpm install --frozen-lockfile)
```

## Helm

Run `node replay.mjs helm ../renovate`. The registry returns an index with an ETag. A second lookup uses the disk cache, then the replay advances the clock by 31 minutes and clears the in-memory cache again.

At the pinned commit, the next lookup requests the full index. The assertion expects the saved ETag in `If-None-Match`, which lets the registry return HTTP 304 and the datasource reuse the chart version already on disk.

To compare the same requests against the fix, check out [the Helm PR](https://github.com/renovatebot/renovate/pull/48671).

```sh
git -C ../renovate fetch origin refs/pull/48671/head
git -C ../renovate checkout --detach FETCH_HEAD
node replay.mjs helm ../renovate
```

## RPM

Run `node replay.mjs rpm ../renovate`. Two packages share one compressed primary index. Its filename includes the SHA-256 checksum advertised in `repomd.xml`, and the registry returns HTTP 405 for `HEAD`.

At the pinned commit, the first lookup downloads the manifest and the primary archive. The second lookup sends `HEAD` and downloads the archive again. The assertion expects the first two downloads to cover both lookups.

To compare the same requests against the fix, check out [the RPM PR](https://github.com/renovatebot/renovate/pull/48672).

```sh
git -C ../renovate fetch origin refs/pull/48672/head
git -C ../renovate checkout --detach FETCH_HEAD
node replay.mjs rpm ../renovate
```

## Cargo

Run `node replay.mjs crate ../renovate`. The replay looks up the same crate four times using one disk cache. The second lookup uses the fresh cache. After it expires, the registry still has version `1.0.0`. By the fourth lookup, the registry has version `1.1.0`.

At the pinned commit, all three requests download the index entry. The assertion expects the two refresh requests to include the saved ETag. The registry then returns HTTP 304 for the unchanged entry and HTTP 200 with the new version after the update.

## Maven

Run `node replay.mjs maven ../renovate`. The registry lists version `1.0` before its POM is available. At the pinned commit Renovate gets two HTTP 404 responses for that POM, first during release discovery and again during validation. The replay expects one request, then starts a new repository run in which the POM is available.

## sbt

Run `node replay.mjs sbt ../renovate`. The Maven registry serves the exact artifact `org.example:demo_2.13` and returns 404 for directory listings. At the pinned commit Renovate probes both group directory paths on the cold and warm lookups. The replay expects one metadata request and one POM request in total, and checks the release timestamp.
