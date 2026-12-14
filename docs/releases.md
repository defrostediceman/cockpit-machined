# Releases

Releases are automatic. There is no release PR and no hand-made tag.

## When a release happens

On every push to `main`, the Tag workflow runs `just tag-release`. It reads
the [Conventional Commits](https://www.conventionalcommits.org/) since the
last `vX.Y.Z` tag:

| Commit | Release |
| --- | --- |
| `fix`, `perf`, `revert` | Patch |
| `feat` | Minor |
| `!` after the type, or `BREAKING CHANGE:` | Major, or minor before 1.0 |
| Anything else | None |

With no tag yet, it counts from `v0.6.1`. `just next` prints the tag the
checkout would get.

## What a release does

The Release workflow runs on the new tag:

1. **Check**: the tag, the commits since the last release, and `just check`.
2. **Build** with `just assets`:
   - `cockpit-machined-X.Y.Z.tar.xz`: source with built bundles
   - `cockpit-machined-node-X.Y.Z.tar.xz`: npm modules, to rebuild the
     bundles
   - `cockpit-machined` and `cockpit-nftables` RPMs for Fedora 45
   - `cockpit-machined-X.Y.Z.raw` and `cockpit-nftables-X.Y.Z.raw`:
     systemd-sysext images of the RPMs, made by `just sysext`
   - `cockpit-machined.raw` and `cockpit-nftables.raw`: the same images
     without the version in the name, for `releases/latest/download/`
   - `SHA256SUMS`
3. **Sign** with Sigstore, when the repository is public.
4. **Publish** as GitHub release `vX.Y.Z`. Only the highest version is
   marked latest.

Each RPM is checked to hold only its own page, need only what Fedora has,
and, for `cockpit-nftables`, ship its unit disabled. Each sysext image is
checked to hold exactly the files of its RPM and to be for the same Fedora
release. The images carry the SELinux labels that the Fedora policy in the
build image gives those paths, so they build the same on hosts without
SELinux.

Everything builds in the Fedora image that `packaging/Containerfile` pins by
digest. Dependabot updates the pins. The spec rebuilds the bundles with
Fedora's esbuild and needs neither just nor make.

## Signing

Signatures are keyless: the Release workflow signs as itself, and Sigstore
records that identity in its public transparency log. A private repository
skips signing and ships `SHA256SUMS` only. See [install.md](install.md) to
verify.

## Try it

```sh
just dry-run
```

This builds, checks and signs the files of a `v0.0.0` with a throwaway key,
offline, and publishes nothing. CI runs it on every pull request.

```sh
just assets vX.Y.Z /tmp/release
```

This builds the files of a real version locally.

## When a release fails

- Release failed: re-run its failed jobs.
- Release never started: re-run the Tag workflow on that commit. It starts
  Release on a tag that has no release yet.
