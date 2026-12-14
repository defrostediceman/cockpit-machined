# Install

## Requirements

- Fedora 45. Other distributions are not packaged or tested.
- Cockpit 215 or later.
- systemd 261 or later, with `systemd-container`.
- For virtual machines: QEMU with UEFI firmware, which the RPM pulls in.
  `swtpm` gives VMs a TPM and is recommended.
- For the networking page: systemd-networkd managing the network.
- For the firewall: `nft`.

## From a release

Each [release](https://github.com/defrostediceman/cockpit-machined/releases)
has two RPMs, and the same two packages as sysext images.

Install both from the latest release:

```sh
curl -fsSL https://api.github.com/repos/defrostediceman/cockpit-machined/releases/latest \
  | grep -o 'https://[^"]*\.noarch\.rpm"' | tr -d '"' \
  | xargs sudo dnf install -y
```

Install one package, or a pinned version:

```sh
v=0.7.0
base=https://github.com/defrostediceman/cockpit-machined/releases/download/v$v
sudo dnf install -y $base/cockpit-machined-$v-1.fc45.noarch.rpm
sudo dnf install -y $base/cockpit-nftables-$v-1.fc45.noarch.rpm
```

Log in to Cockpit again. The menu shows "Virtual machines (systemd)",
"Containers (systemd)", "Networking (systemd)" and "Firewall (nftables)".

## On bootc and other image-based hosts

Where `dnf install` does not last, as on a bootc host, use the
[systemd-sysext](https://www.freedesktop.org/software/systemd/man/latest/systemd-sysext.html)
images in each release: `cockpit-machined-X.Y.Z.raw` and
`cockpit-nftables-X.Y.Z.raw`. Each release also has them as
`cockpit-machined.raw` and `cockpit-nftables.raw`, so the links under
`releases/latest/download/` always give the newest.

```sh
base=https://github.com/defrostediceman/cockpit-machined/releases/latest/download
sudo mkdir -p /var/lib/extensions
for p in cockpit-machined cockpit-nftables; do
    sudo curl -fsSLo /var/lib/extensions/$p.raw $base/$p.raw
done
sudo systemd-sysext refresh
```

For one version, use `releases/download/vX.Y.Z/cockpit-machined-X.Y.Z.raw`
and the same for `cockpit-nftables`.

- The images merge into `/usr` at once and again at every boot.
  `systemd-sysext status` lists them.
- To update, download them again over the old files and refresh again.
- To remove, run `sudo systemctl disable --now cockpit-nftables.service`,
  delete the files and refresh again.
- They hold the files of the RPMs, with the SELinux labels Fedora gives
  them. What the RPMs would pull in, such as QEMU, `systemd-container` and
  `nft`, has to be on the host already.
- They are for Fedora 45. On another release, systemd-sysext skips them.
- They do not merge where `/usr` is already two overlays deep, as after
  `bootc usr-overlay` on a composefs host. The kernel allows no more.

## Verify a download

Every release has `SHA256SUMS`:

```sh
sha256sum --check --ignore-missing SHA256SUMS
```

Releases from the public repository are also signed with Sigstore:

```sh
cosign verify-blob FILE --bundle FILE.sigstore.json \
    --certificate-identity https://github.com/defrostediceman/cockpit-machined/.github/workflows/release.yaml@refs/tags/vX.Y.Z \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
gh attestation verify FILE --repo defrostediceman/cockpit-machined
```

For a file from `releases/latest/download/`, whose tag you do not know,
match any release tag:

```sh
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
    --certificate-identity-regexp '^https://github\.com/defrostediceman/cockpit-machined/\.github/workflows/release\.yaml@refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$' \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

## From source

```sh
just build
sudo just install
sudo systemctl daemon-reload
```

Build as your user first: `just install` only copies what `just build` made.

This installs into `/usr/local/share/cockpit` and the firewall unit into
`/usr/local/lib/systemd/system`. `just install-machined` and
`just install-nftables` install one package. `PREFIX`, `DESTDIR` and
`UNITDIR` change the paths. Nothing pulls in dependencies this way.

For development, `just devel-install` links the build into
`~/.local/share/cockpit` for your user instead.

## The firewall unit

`cockpit-nftables` ships `cockpit-nftables.service`, which loads the zones
at boot. Installing the package does not enable it. The page enables it when
you save the first permanent zone.

Removing the package stops and disables the unit, which unloads the zones.
`/etc/nftables/cockpit-nftables.nft` stays.
