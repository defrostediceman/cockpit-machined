# Install

## Requirements

- Fedora 45. Other distributions are not packaged or tested.
- Cockpit 215 or later.
- systemd 261 or later, with `systemd-container`.
- For virtual machines: QEMU with UEFI firmware, which the RPM pulls in.
  `swtpm` gives VMs a TPM, `virtiofsd` shares directories with them, and
  `restic` [backs them up](backups.md). All three are recommended.
- For the networking page: systemd-networkd managing the network.
- For the firewall: `nft`.

## From a release

Each [release](https://github.com/defrostediceman/cockpit-machined/releases)
has three RPMs, and the same packages as sysext images. The
[README](../README.md) lists the pages in each. `cockpit-machined` and
`cockpit-nftables` are for x86_64 and aarch64, `cockpit-image` is the same for both.

Install all of them from the latest release:

```sh
curl -fsSL https://api.github.com/repos/defrostediceman/cockpit-machined/releases/latest \
  | grep -oE "https://[^\"]*\.(noarch|$(uname -m))\.rpm\"" | tr -d '"' \
  | xargs sudo dnf install -y
```

Install one package, or a pinned version:

```sh
v=X.Y.Z
base=https://github.com/defrostediceman/cockpit-machined/releases/download/v$v
sudo dnf install -y $base/cockpit-machined-$v-1.fc45.$(uname -m).rpm
sudo dnf install -y $base/cockpit-image-$v-1.fc45.noarch.rpm
sudo dnf install -y $base/cockpit-nftables-$v-1.fc45.$(uname -m).rpm
```

In older releases all three end in `noarch.rpm`.

Log in to Cockpit again to see the pages. "System image" is only there on hosts
that boot with bootc.

Releases before v0.23.0 have the "Extensions" page in `cockpit-machined` and no
`cockpit-image`. Install it when you update from one of them.

A host that also has cockpit-machines, cockpit-podman, cockpit-networkmanager
or firewalld's page shows two entries with the same name. Rename ours with an
override file, for example:

```sh
echo '{ "menu": { "network": { "label": "Networking (systemd)" } } }' |
    sudo tee /etc/cockpit/machined.override.json
```

The menu entries of `machined` are `index`, `containers`, `network`, `backups` and `units`.
The storage page is `index` of `storage`, the firewall `index` of `nftables`, and
the pages of `cockpit-image` are `index` of `extensions` and of `system-image`.

"Storage" is hidden while cockpit-storaged is installed, see [Storage](storage.md).

## On bootc and other image-based hosts

Where `dnf install` does not last, as on a bootc host, use the
[systemd-sysext](https://www.freedesktop.org/software/systemd/man/latest/systemd-sysext.html)
images in each release: `cockpit-machined-X.Y.Z-fcNN.raw`,
`cockpit-image-X.Y.Z-fcNN.raw` and `cockpit-nftables-X.Y.Z-fcNN.raw`, for
Fedora NN. Releases before v0.15.0 call
them `cockpit-machined-X.Y.Z.raw` and `cockpit-nftables-X.Y.Z.raw`.

[systemd-sysupdate](https://www.freedesktop.org/software/systemd/man/latest/systemd-sysupdate.html)
installs them and keeps them up to date. It reads `SHA256SUMS` of the latest
release, checks its GPG signature, downloads the newest images and checks
them against it. Install the key it checks with first. The fingerprint must
be `8C6B7F56D40A521D14B12B90A119E03F2C621DB5`:

```sh
curl -fsSL https://raw.githubusercontent.com/defrostediceman/actions/main/SUMS-GPG-KEY-defrostediceman -o sums-key.asc
gpg --show-keys sums-key.asc
gpg --dearmor < sums-key.asc | sudo tee /etc/systemd/import-pubring.pgp > /dev/null
```

systemd 262 reads `/etc/systemd/import-pubring.pgp` beside its own keyring.
Then give systemd-sysupdate one transfer file for each package, as a
component of its own:

```sh
sudo mkdir -p /etc/sysupdate.cockpit-machined.d /var/lib/extensions.d /var/lib/extensions
for p in cockpit-machined cockpit-image cockpit-nftables; do
sudo tee /etc/sysupdate.cockpit-machined.d/$p.transfer > /dev/null <<EOF
[Transfer]
Verify=yes

[Source]
Type=url-file
Path=https://github.com/defrostediceman/cockpit-machined/releases/latest/download/
MatchPattern=$p-@v-fc%w.raw

[Target]
Type=regular-file
Path=/var/lib/extensions.d/
MatchPattern=$p-@v-fc%w.raw
CurrentSymlink=/var/lib/extensions/$p.raw
InstancesMax=2
EOF
done
```

Then install the latest release and merge it:

```sh
sudo /usr/lib/systemd/systemd-sysupdate -C cockpit-machined update
sudo systemd-sysext refresh
```

- `systemd-sysupdate` is in `/usr/lib/systemd`, not on `PATH`.
- `update` downloads the images of the newest release into
  `/var/lib/extensions.d` and points `/var/lib/extensions/cockpit-machined.raw`,
  `cockpit-image.raw` and `cockpit-nftables.raw` at them. It keeps the previous version too.
- To update, run both commands again. `-C cockpit-machined check-new` prints
  the newer version if there is one. To update on a schedule, run them from a
  timer of your own.
- `Verify=yes` checks `SHA256SUMS.gpg`, the GPG signature of `SHA256SUMS`,
  and then each image against `SHA256SUMS`. Releases before v0.14.0 have no
  `SHA256SUMS.gpg`: install those with `Verify=no`.
- `%w` in `MatchPattern=` is the host's `VERSION_ID`, so a host only takes
  the images for its own Fedora release.
- The "Extensions" page checks for updates and installs them too.
- The images merge into `/usr` at once and again at every boot.
  `systemd-sysext status` lists them.
- To remove, run `sudo systemctl disable --now cockpit-nftables.service`,
  delete `/etc/sysupdate.cockpit-machined.d`, the three links in
  `/var/lib/extensions` and the images in `/var/lib/extensions.d`, and
  refresh again.
- They hold the files of the RPMs, with the SELinux labels Fedora gives
  them. What the RPMs would pull in, such as QEMU, `systemd-container`, `restic`
  and `nft`, has to be on the host already.
- They are for Fedora 45. On another release, systemd-sysext skips them.
- Those of `cockpit-machined` and `cockpit-nftables` are for x86-64 only, and
  systemd-sysext skips them on another architecture. Use the RPMs on aarch64.
- They do not merge where `/usr` is already two overlays deep, as after
  `bootc usr-overlay` on a composefs host. The kernel allows no more.

## Verify a download

Every release has `SHA256SUMS`:

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

From v0.14.0 it is signed with the shared sums key, fingerprint
`8C6B7F56D40A521D14B12B90A119E03F2C621DB5`, as `SHA256SUMS.gpg`:

```sh
curl -fsSL https://raw.githubusercontent.com/defrostediceman/actions/main/SUMS-GPG-KEY-defrostediceman |
    gpg --import
gpg --verify SHA256SUMS.gpg SHA256SUMS
```

The RPMs of releases after v0.9.0 are signed with the
shared RPM key, fingerprint
`E3319381AA1F348D60172DD3B390925606D84E2CD2B8793B439F6918EF6EBB26`. It needs
rpm 6, as in Fedora 45:

```sh
sudo rpm --import https://raw.githubusercontent.com/defrostediceman/actions/main/RPM-GPG-KEY-defrostediceman
rpmkeys --checksig cockpit-*.rpm
```

Every file of those releases is also signed with Sigstore, by the shared
release workflow:

```sh
cosign verify-blob FILE --bundle FILE.sigstore.json \
    --certificate-identity https://github.com/defrostediceman/actions/.github/workflows/release.yaml@refs/heads/main \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com \
    --certificate-github-workflow-repository defrostediceman/cockpit-machined \
    --certificate-github-workflow-ref refs/tags/vX.Y.Z
gh attestation verify FILE --repo defrostediceman/cockpit-machined \
    --source-ref refs/tags/vX.Y.Z \
    --cert-identity https://github.com/defrostediceman/actions/.github/workflows/release.yaml@refs/heads/main
```

Releases v0.7.0 to v0.9.0 were signed by this repository's own workflow:

```sh
cosign verify-blob FILE --bundle FILE.sigstore.json \
    --certificate-identity https://github.com/defrostediceman/cockpit-machined/.github/workflows/release.yaml@refs/tags/vX.Y.Z \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify FILE --repo defrostediceman/cockpit-machined
```

## From source

```sh
just build
sudo just install
sudo systemctl daemon-reload
```

Build as your user first: `just install` only copies what `just build` made.

This installs the pages into `/usr/local/share/cockpit`, the programs into
`/usr/local/libexec`, and the units for the firewall and for
[notifications](backups.md#notifications) into `/usr/local/lib/systemd/system`. `just install-machined`,
`just install-image` and `just install-nftables` install one package. `PREFIX`, `DESTDIR` and
`UNITDIR` change the paths. Nothing pulls in dependencies this way.

For development, `just devel-install` links the build into
`~/.local/share/cockpit` for your user instead.

## The firewall unit

`cockpit-nftables` ships `cockpit-nftables.service`, which loads the rules
at boot. Installing the package does not enable it. The page enables it when
you save the first permanent rule.

It runs early, before the network, and waits for nothing else. Fedora's
`nftables.service` starts later and flushes the whole ruleset when it
reloads. A drop-in for it, `nftables.service.d/50-cockpit-nftables.conf`,
loads our rules again after every start and reload of `nftables.service`.

Removing the package stops and disables the unit, which unloads the rules.
`/etc/nftables/cockpit-nftables.nft` stays.
