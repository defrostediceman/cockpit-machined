# Testing

| Level | Command | Needs |
| --- | --- | --- |
| Unit | `just unit` | Node, and Go for the programs |
| Lint, type check, unit tests, build | `just check` | podman |
| Browser, against a test VM | `just vm-check KEY` | KVM, podman, sudo |
| The CI workflow | `just act` | podman |

## Unit tests

```sh
just unit
just unit test/unit/rollback.test.js
```

Tests live in `test/unit/NAME.test.js` and use `node:test` and
`node:assert/strict`. They import the TypeScript sources directly. Each file
is bundled with esbuild into `tmp/unit` and run with `node --test`.

Only exported functions can be tested, so keep logic in the engine files,
not the dialogs.

### The Cockpit stub

`test/unit/cockpit-stub.js` replaces the `cockpit` module. Each test file
gets its own as `globalThis.cockpitStub`. By default every command succeeds
with no output and every file is missing.

| Member | Use |
| --- | --- |
| `stub.onSpawn(handler)` | Called with `(argv, options)`. Answer a command: output, `stub.fail({ exit_status, message })`, or `undefined` to pass |
| `stub.files[path]` | What `cockpit.file(path).read()` returns |
| `stub.onRead(handler)` | Called with `(path, options)`, returns the content |
| `stub.spawns` | Every `cockpit.spawn` call, in order |
| `stub.replaced` | Every `cockpit.file(path).replace()` |
| `stub.calls` | Spawns and file operations in one list |
| `stub.user` | What `cockpit.user()` returns |
| `stub.reset()` | Clear all of it |

`rollback.test.js` shows generated shell scripts run for real, with
stand-ins for `systemctl` and `systemd-run`, and a mocked clock.

## The test VM

Changes that can cut a host off belong on a throwaway host. `test/vm` builds
one: a Fedora bootc 45 image with the RPMs, systemd-networkd and nftables,
and neither NetworkManager nor firewalld. It boots in QEMU with 2 GiB of
memory.

```sh
just vm-build RPMDIR OUTDIR KEY.pub
just vm-run OUTDIR
just vm-deploy KEY
```

- `vm-build` builds the disk from the RPMs in `RPMDIR` for this architecture,
  using sudo. The `nm` variant has NetworkManager and firewalld instead.
- `vm-run` boots it. Cockpit is on `https://127.0.0.1:29090` and SSH on port
  29022, with a second interface on 29122.
- `vm-deploy` copies the current `dist/`, `dist-storage/`, `dist-image/` and
  `dist-nftables/` onto it.
  The programs in `/usr/libexec` stay those of the RPMs.

It needs KVM, and nested virtualisation for VMs inside it. The passwords are
in `test/vm/Containerfile`: it is for tests only.

### From nothing

Nothing of the test VM has to be kept: it all comes back from the repository.
`just vm-ci` does what CI does in one go:

```sh
just assets v0.0.0 /var/tmp/cmtest-rpms
just vm-ci /var/tmp/cmtest-rpms ~/.cache/cmtest
```

- `assets` builds the RPMs, with the rest of a release, into an empty
  directory.
- `vm-ci` makes a throwaway SSH key, downloads the Alpine cloud image that the
  `vms` group boots and checks it against a pinned SHA-512, builds the test VM
  and runs every group of browser tests.
- Afterwards `~/.cache/cmtest` holds `key`, `alpine-cloud.qcow2` and the disk
  in `vm/`. Boot it again with `just vm-run ~/.cache/cmtest/vm` and test with
  `just vm-check ~/.cache/cmtest/key`.
- The disk image and the build image take some 5 GB of `/var`. Delete the
  directory when you are done.

## Browser tests

`test/browser` has Playwright scripts that drive the pages. Run
`npm ci` in that directory once.

```sh
just vm-check KEY
just vm-check KEY firewall network containers vms extensions units sysimage sysupdate guests limited reboot
just pw-vm tfwlook.mjs
```

`vm-check` runs groups of scripts and checks the host over SSH after each
step:

- real traffic through the firewall, between two network namespaces and the
  host
- refused changes leave the rules alone
- unconfirmed changes are undone after 30 seconds

Everything the tests create is named `cmtest*` and is removed afterwards.
Run `just vm-check` with no arguments for the groups and options.

`just pw-local` runs the read-only scripts (`tnet.mjs`, `tfwlook.mjs`)
against your own Cockpit. All others refuse to run outside the test VM.

### Writing a script

- A script is a list of named steps, run by `steps()` in `lib.mjs`.
  `CMTEST_STEPS` picks and orders them.
- Wait for something on the page, or on the host with `hostHas()`. Avoid
  fixed sleeps.
- Name everything `cmtest*`, and clean up only what the script made.

## CI

CI runs on every pull request:

1. Commit lint
2. `just check`
3. `just dry-run`
4. `just vm-ci`, which builds the test VM from the PR's RPMs, boots it under
   KVM and runs every browser test group: `vms` in one job and the others in a
   second one, as together they take longer than a job may
   (on GitHub's AMD runners, VMs inside the test VM are emulated)

`just act check` and `just act release` run those jobs locally with
[act](https://nektosact.com/), `just act list` lists them. For the browser
tests use `just vm-ci`: their two jobs need the same ports, so they can't run
side by side on one host. It runs as your user, so only run it on code you trust.
The recipe comes from
[defrostediceman/actions](https://github.com/defrostediceman/actions), which
it fetches on each run, so it needs the network.
