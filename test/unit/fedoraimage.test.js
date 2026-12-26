/* The signed checksums of the cloud images of Fedora.  The script runs for
 * real, with the gpg and gpgv of this machine, on a temporary directory in the
 * place of /etc and /usr/share.  A stand-in for curl gives it the checksums.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { fedoraImageSha256, isFedoraImage } from '../../src/machinedApi/fedoraimage.ts';

const stub = globalThis.cockpitStub;

const DIR = "//example.com/releases/99/Cloud/x86_64/images/";
const IMAGE = "Fedora-Cloud-Base-Generic-99-1.2.x86_64.qcow2";
const SHA256 = "97e9d7a16021e6d07fbe28cce398f5847fc00c574991fbff65d95fd5e032d389";

/* The checksum of an image of a release 99, and the key that signed it, which was made for this test */
const CHECKSUMS = `-----BEGIN PGP SIGNED MESSAGE-----
Hash: SHA256

# Fedora-Cloud-Base-Generic-99-1.2.x86_64.qcow2: 9 bytes
SHA256 (Fedora-Cloud-Base-Generic-99-1.2.x86_64.qcow2) = 97e9d7a16021e6d07fbe28cce398f5847fc00c574991fbff65d95fd5e032d389
-----BEGIN PGP SIGNATURE-----

iHUEARYIAB0WIQQndrRQDsn0vAmuZ2S8lsMPETSdawUCay9Z8AAKCRC8lsMPETSd
a0SJAP4lK6d282CCGolL1KEYiXkEab0zc1xfR6DDNZJTTMBNGAEAwNN1A+Zxe8mp
s5qdN6mqzKCtK1meBJeP2EomkgximgI=
=Y8ws
-----END PGP SIGNATURE-----
`;

const KEY = `-----BEGIN PGP PUBLIC KEY BLOCK-----

mDMEay9Z8BYJKwYBBAHaRw8BAQdAvtt5jUUUxAyJdAMt2hkmHeEk91EBvwJqPVMf
NZikG460CVRlc3QgKDk5KYiTBBMWCgA7FiEEJ3a0UA7J9LwJrmdkvJbDDxE0nWsF
AmsvWfACGwMFCwkIBwICIgIGFQoJCAsCBBYCAwECHgcCF4AACgkQvJbDDxE0nWsC
qAEAxz2sOd3u/cLtksT+x2OKqIVHLRlAx/v/wv5fgFdwdtEBAOwUDSuDqMFw2PGi
lu2QdYwhg41c/yp23IDoKX3S/RQA
=5M0n
-----END PGP PUBLIC KEY BLOCK-----
`;

let tmp;
let commandPath;

const write = (file, content) => {
    fs.mkdirSync(path.dirname(tmp + file), { recursive: true });
    fs.writeFileSync(tmp + file, content);
};

beforeEach(() => {
    stub.reset();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-fedora-"));
    commandPath = `${tmp}/bin:${process.env.PATH}`;
    fs.mkdirSync(`${tmp}/bin`);
    fs.writeFileSync(`${tmp}/bin/curl`, `#!/bin/sh
echo "$*" > ${tmp}/curl.log
while [ "$1" != -o ]; do shift; done
[ -e ${tmp}/checksums ] || { echo "curl: (92) stream error" >&2; exit 92; }
cp ${tmp}/checksums "$2"
`, { mode: 0o755 });
    write("/checksums", CHECKSUMS);
    write("/usr/share/pki/rpm-gpg/RPM-GPG-KEY-fedora-99-primary", KEY);
    stub.onSpawn(([, option, script, ...args]) => {
        const here = script.replaceAll("/etc/pki/", `${tmp}/etc/pki/`).replaceAll("/usr/share/", `${tmp}/usr/share/`);
        const result = spawnSync("/bin/sh", [option, here, ...args], { encoding: "utf8", env: { PATH: commandPath, TMPDIR: tmp } });
        return result.status == 0 ? result.stdout : stub.fail({ exit_status: result.status, message: result.stderr.trim() });
    });
});

afterEach(() => {
    const left = fs.readdirSync(tmp).filter(name => name.startsWith("tmp."));
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.deepEqual(left, []);
});

test("the cloud images of Fedora are known by their names", () => {
    for (const name of [IMAGE, "Fedora-Cloud-Base-UEFI-UKI-45-1.4.x86_64.qcow2", "Fedora-Cloud-Base-AmazonEC2-45-1.4.aarch64.raw.xz",
        "Fedora-Cloud-Base-39-1.5.x86_64.qcow2"])
        assert.ok(isFedoraImage("https:" + DIR + name), name);
    for (const name of ["Fedora-Cloud-Base-Generic-Rawhide-20261225.n.0.x86_64.qcow2", "Fedora-Cloud-Base-Generic-45_Beta-1.3.x86_64.qcow2",
        "Fedora-Cloud-Base-GCE-45-1.4.x86_64.tar.gz", IMAGE + "?x=1", IMAGE + "#x", "x/../" + IMAGE + ".zip", "alpine.qcow2"])
        assert.ok(!isFedoraImage("https:" + DIR + name), name);
    assert.ok(!isFedoraImage("file:///srv/" + IMAGE));
    assert.ok(!isFedoraImage("https://example.com/a?b=/" + IMAGE));
});

describe("the checksum that Fedora has signed", () => {
    test("comes from the file of that release, compose and architecture, over https alone", async () => {
        assert.equal(await fedoraImageSha256("http:" + DIR + IMAGE), SHA256);
        const asked = fs.readFileSync(tmp + "/curl.log", "utf8");
        assert.match(asked, / --proto =https /);
        assert.ok(asked.endsWith(` https:${DIR}Fedora-Cloud-99-1.2-x86_64-CHECKSUM\n`), asked);
        assert.equal(stub.spawns[0].options.superuser, undefined);
    });

    test("is refused when the file was changed or is not signed", async () => {
        for (const content of [CHECKSUMS.replace("97e9", "97e8"), `SHA256 (${IMAGE}) = ${SHA256}\n`, "", CHECKSUMS + CHECKSUMS]) {
            write("/checksums", content);
            await assert.rejects(fedoraImageSha256("https:" + DIR + IMAGE), /not signed with the key of Fedora 99/);
        }
    });

    test("is not taken from what stands around the signed part", async () => {
        const other = "Fedora-Cloud-Base-Other-99-1.2.x86_64.qcow2";
        const line = `SHA256 (${other}) = ${"0".repeat(64)}\n`;
        write("/checksums", line + CHECKSUMS + line);
        await assert.rejects(fedoraImageSha256("https:" + DIR + other), /has not signed a checksum for Fedora-Cloud-Base-Other/);
        write("/checksums", line.replace(other, IMAGE) + CHECKSUMS);
        assert.equal(await fedoraImageSha256("https:" + DIR + IMAGE), SHA256);
    });

    test("needs the key of that very release", async () => {
        fs.renameSync(tmp + "/usr/share/pki/rpm-gpg/RPM-GPG-KEY-fedora-99-primary", tmp + "/usr/share/pki/rpm-gpg/RPM-GPG-KEY-fedora-98-primary");
        await assert.rejects(fedoraImageSha256("https:" + DIR + IMAGE), /does not have the key of Fedora 99/);
        assert.equal(fs.existsSync(tmp + "/curl.log"), false);
    });

    test("needs the tools, and the file", async () => {
        fs.rmSync(tmp + "/checksums");
        await assert.rejects(fedoraImageSha256("https:" + DIR + IMAGE), /could not be read: curl: \(92\) stream error/);
        commandPath = tmp + "/bin";
        await assert.rejects(fedoraImageSha256("https:" + DIR + IMAGE), /needs curl, gpg and gpgv/);
    });

    test("is not asked for with another address", async () => {
        await assert.rejects(fedoraImageSha256("https://example.com/alpine.qcow2"), /not the address of a cloud image of Fedora/);
        assert.deepEqual(stub.spawns, []);
    });
});
