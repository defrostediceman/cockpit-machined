/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The signed checksums of the cloud images of Fedora.
 *
 * systemd only knows files called SHA256SUMS.  Fedora has a "-CHECKSUM" file
 * next to its images, signed with the key of the release.
 */

import cockpit from 'cockpit';

import { errorMessage } from '../helpers';

const _ = cockpit.gettext;

/* The name has the release, the compose and the architecture, which are in
 * the name of the checksums as well.  Pre-releases have other names, and the
 * checksums of Rawhide are not signed.
 */
const CLOUD_IMAGE = /^https?:(\/\/[^\s?#]+\/)(Fedora-Cloud-Base-(?:[A-Za-z0-9-]+-)?(\d+)-(\d+\.\d+)\.([a-z0-9_]+)\.(?:qcow2|raw\.xz))$/;

export const isFedoraImage = (url: string): boolean => CLOUD_IMAGE.test(url);

/* curl exits with up to 101 on its own account */
const NO_KEY = 110;
const NOT_SIGNED = 111;
const NO_TOOL = 112;

/* Prints the checksums at the address $1 when the key called $2 has signed
 * them.  Only what gpgv writes was signed: there can be more in the file.
 */
const SIGNED_CHECKSUMS = `
for tool in curl gpg gpgv; do
    command -v $tool >/dev/null || exit ${NO_TOOL}
done
key=
for dir in /etc/pki/rpm-gpg /usr/share/pki/rpm-gpg /usr/share/distribution-gpg-keys/fedora; do
    if [ -z "$key" ] && [ -r "$dir/$2" ]; then key=$dir/$2; fi
done
[ -n "$key" ] || exit ${NO_KEY}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -q -fsSL --globoff --proto =https --max-time 60 --max-filesize 1048576 -o "$tmp/checksums" "$1"
gpg --homedir "$tmp" --dearmor < "$key" > "$tmp/key"
gpgv --homedir "$tmp" --keyring "$tmp/key" --output - "$tmp/checksums" > "$tmp/signed" || exit ${NOT_SIGNED}
cat "$tmp/signed"
`;

/* The SHA-256 of an image, as Fedora has signed it.  Nothing here needs
 * administrative access.
 */
export async function fedoraImageSha256(url: string): Promise<string> {
    const [, dir, image, release, compose, arch] = CLOUD_IMAGE.exec(url) ?? [];
    if (!image)
        throw new Error(_("This is not the address of a cloud image of Fedora"));

    let signed: string;
    try {
        signed = await cockpit.spawn(["sh", "-ec", SIGNED_CHECKSUMS, "sh",
            `https:${dir}Fedora-Cloud-${release}-${compose}-${arch}-CHECKSUM`, `RPM-GPG-KEY-fedora-${release}-primary`],
                                     { err: "message" });
    } catch (ex) {
        switch ((ex as cockpit.ProcessError).exit_status) {
        case NO_KEY:
            throw new Error(cockpit.format(_("The image cannot be verified: this host does not have the key of Fedora $0"), release));
        case NOT_SIGNED:
            throw new Error(cockpit.format(_("The checksums of the image are not signed with the key of Fedora $0"), release));
        case NO_TOOL:
            throw new Error(_("The image cannot be verified: this host needs curl, gpg and gpgv for that"));
        default:
            throw new Error(cockpit.format(_("The checksums of the image could not be read: $0"), errorMessage(ex)));
        }
    }

    const start = `SHA256 (${image}) = `;
    const sha256 = signed.split("\n").find(line => line.startsWith(start))
            ?.slice(start.length);
    if (!sha256 || !/^[0-9a-f]{64}$/.test(sha256))
        throw new Error(cockpit.format(_("Fedora has not signed a checksum for $0"), image));
    return sha256;
}
