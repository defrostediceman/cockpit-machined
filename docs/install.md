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
has two RPMs.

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
