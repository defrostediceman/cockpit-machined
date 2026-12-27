# Releases

Releases are automatic. There is no release PR and no hand-made tag.

## When a release happens

On every push to `main`, the Tag workflow runs the `release-tag` action of
[defrostediceman/actions](https://github.com/defrostediceman/actions). It
reads the [Conventional Commits](https://www.conventionalcommits.org/) since the
last `vX.Y.Z` tag:

| Commit | Release |
| --- | --- |
| `fix`, `perf`, `revert` | Patch |
| `feat` | Minor |
| `!` after the type, or `BREAKING CHANGE:` | Major, or minor before 1.0 |
| Anything else | None |

`just next` prints the tag the checkout would get.

## What a release does

The Release workflow runs on the new tag. It calls the shared one of
[defrostediceman/actions](https://github.com/defrostediceman/actions#releases):

1. **Check**: the tag, the commits since the last release, and `just check`.
2. **Build** with `just assets`:
   - `cockpit-machined-X.Y.Z.tar.xz`: source with built bundles
   - `cockpit-machined-node-X.Y.Z.tar.xz`: npm modules, to rebuild the
     bundles
   - `cockpit-machined`, `cockpit-image` and `cockpit-nftables` RPMs for
     Fedora 45. The first and the last are built for x86_64 and for aarch64, both
     on x86_64
   - `PACKAGE-X.Y.Z-fcNN.raw`: a systemd-sysext image of each RPM for Fedora
     NN on x86-64, made by `just sysext`
3. **Sign**, when the repository is public, in a job that runs none of this
   repository's code:
   - the RPMs with the shared post-quantum RPM key, the `RPM_SIGNING_KEY`
     secret of the `release` environment, which only `v*` tags reach
   - `SHA256SUMS`, as `SHA256SUMS.gpg`, with the shared Ed25519 sums key,
     the `SUMS_SIGNING_KEY` secret of the same environment, for
     systemd-sysupdate's `Verify=yes`
   - every file, and the `SHA256SUMS` it writes, with Sigstore, and a build
     provenance attestation
4. **Publish** as GitHub release `vX.Y.Z`, through a draft. Only the
   highest version is marked latest.

Each RPM is checked to hold only its own pages, and programs of its own
architecture, to need only what Fedora has, and, for `cockpit-nftables`, to ship its unit disabled. Each sysext image is
checked to hold exactly the files of its RPM and to be for the same Fedora
release. `just sysext` runs the builder of
[defrostediceman/actions](https://github.com/defrostediceman/actions) at its
`main`. It gives the paths the SELinux labels of Fedora's policy, so the
images build the same on hosts without SELinux.

Everything else builds in the Fedora image that `packaging/Containerfile` pins by
digest. Dependabot updates the pins. The spec rebuilds the bundles with
Fedora's esbuild, builds the programs for the `--target` of rpmbuild, and needs
neither just nor make.

## Signing

Sigstore signatures are keyless: the shared workflow signs as itself, for the
repository and tag that called it, and
Sigstore records that identity in its public transparency log. The RPMs also
carry an OpenPGP v6 signature (ML-DSA-65+Ed25519) by the key that
[defrostediceman/actions](https://github.com/defrostediceman/actions)
publishes, which `rpm` and `dnf` check. `SHA256SUMS.gpg` is signed by the
sums key that it publishes too, which systemd-sysupdate checks. A private
repository skips signing
and ships `SHA256SUMS` only. See [install.md](install.md) to verify.

## Try it

```sh
just dry-run
```

This builds, checks and signs the files of a `v0.0.0` with throwaway keys and
publishes nothing. CI does the same on every pull request.

```sh
just assets vX.Y.Z /tmp/release
```

This builds the files of a real version locally.

## When a release fails

- Release failed: re-run its failed jobs.
- Release never started: re-run the Tag workflow on that commit. It starts
  Release on a tag that has no release yet.
