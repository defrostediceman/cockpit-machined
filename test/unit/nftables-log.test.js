/* The reader of logged packets: what the page takes from it, and the program itself with packets of the kernel. */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { afterEach, describe, mock, test } from 'node:test';

import cockpit from 'cockpit';

import { readLog, readLogError } from '../../src/nftables/log.ts';
import { formatTable } from '../../src/nftables/rules.ts';

const stub = globalThis.cockpitStub;

describe("what the page takes from the reader", () => {
    afterEach(() => mock.restoreAll());

    test("whole lines, and the rest with the next ones", () => {
        let data;
        mock.method(cockpit, "spawn", () => ({ stream: callback => { data = callback } }));
        const got = [];
        readLog(["7"], logged => got.push(logged));
        assert.equal(data('[{"busy": 7}]\n[{"time": 1, "missed": true}, {"ti'), 14);
        assert.equal(data('[{"time": 1, "missed": true}, {"time": 2, "missed": true}]\n[{"busy": 9}]\n'), 73);
        assert.deepEqual(got, [[{ busy: 7 }], [{ time: 1, missed: true }, { time: 2, missed: true }, { busy: 9 }]]);
    });

    test("why it ended, also when only the page is installed", () => {
        stub.reset();
        readLog(["7"], () => null);
        const [{ argv: [sh, ...args] }] = stub.spawns;
        const missing = args.map(arg => arg === "cockpit-nftables-log" ? "cmtest-missing" : arg);
        assert.equal(spawnSync(sh, missing).status, 127);
        assert.match(readLogError({ exit_status: 127, message: "sh: exec: not found" }), /^The program cockpit-nftables-log, .* is not on this host\.$/);
        assert.equal(readLogError({ exit_status: 1, message: "NFLOG group 7: invalid argument" }), "NFLOG group 7: invalid argument");
    });
});

/* In a network namespace of a user namespace, as the rules are tried in nftables.test.js */
describe("the reader for real", () => {
    const inNamespace = (argv, input) => spawnSync("unshare", ["-Urn", ...argv], { input, encoding: "utf8", timeout: 60000 });
    const program = path.resolve("tmp/unit/cockpit-nftables-log");
    const build = spawnSync("go", ["build", "-C", "programs", "-o", program, "./cockpit-nftables-log"],
                            { encoding: "utf8", env: { ...process.env, CGO_ENABLED: "0", GOTOOLCHAIN: "local" } });
    const skip = build.status !== 0
        ? "the reader cannot be built here: " + (build.error?.message ?? build.stderr)
        : inNamespace(["sh", "-c", "nft list tables && ip link"]).status === 0 ? false : "nft and ip cannot be run in a user namespace here";

    // where the checks of a change run, skipping is no way out
    if (skip && process.env.CMTEST_REQUIRE_NFT)
        test("the reader can be run in a user namespace", () => assert.fail(skip + ", and CMTEST_REQUIRE_NFT asks for it"));

    const drop = { type: "drop" };
    const RULES = formatTable({
        sets: [],
        chains: [{ name: "input", policy: "drop", log: true, rules: [{ services: ["5000/udp"], action: drop }, { services: ["5001/udp", "icmp"], action: drop, log: true }] }],
    }, "cockpit_nftables") + 'table ip6 cmtest { chain input { type filter hook input priority -5; udp dport 5002 log prefix "six " group 7; }; }\n';

    const SEND = `
from socket import *
four, six, ping = socket(AF_INET, SOCK_DGRAM), socket(AF_INET6, SOCK_DGRAM), socket(AF_INET, SOCK_RAW, IPPROTO_ICMP)
for port in 5000, 5001:
    four.sendto(b"x", ("127.0.0.1", port))
ping.sendto(bytes([8, 0, 0xf7, 0xff, 0, 0, 0, 0]), ("127.0.0.1", 0))
six.sendto(b"x", ("::1", 5002))
`;

    test("two groups, IPv4, IPv6 and ICMP, and a group that is taken", { skip }, () => {
        stub.reset();
        readLog(["7", "9090"], () => null);
        const [{ argv, options }] = stub.spawns;
        assert.equal(options.superuser, "require");
        const at = argv.indexOf("cockpit-nftables-log");
        assert.notEqual(at, -1);
        const { status, stdout, stderr } = inNamespace(["sh", "-ec", `
wait_for() { for i in $(seq 100); do if "$@"; then return; fi; sleep 0.1; done; echo "never: $*" >&2; exit 1; }
# again until the reader is there
listed() { python3 -c '${SEND}'; grep -q policy "$tmp/first" && grep -q six "$tmp/first"; }
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
ip link set lo up
nft -f -
timeout 30 "$@" > "$tmp/first" &
wait_for listed
timeout 30 "$@" > "$tmp/second" &
wait_for grep -q 9090 "$tmp/second"
kill $(jobs -p)
echo '{"first":['; paste -sd, "$tmp/first"; echo '],"second":['; paste -sd, "$tmp/second"; echo ']}'
`, "sh", program, ...argv.slice(at + 1)], RULES);
        assert.equal(status, 0, stderr);
        const { first, second } = JSON.parse(stdout);
        assert.deepEqual(second.flat(), [{ busy: 7 }, { busy: 9090 }]);

        const packets = first.flat();
        assert.ok(packets.every(({ time }) => Math.abs(time - Date.now() / 1000) < 60));
        const four = { links: ["lo"], from: "127.0.0.1", to: "127.0.0.1" };
        const six = { links: ["lo"], from: "::1", to: "::1", what: "5002/udp" };
        // what a rule does not log is not there
        assert.deepEqual([...new Set(packets.map(({ time, ...packet }) => JSON.stringify(packet)))].sort()
                .map(text => JSON.parse(text)), [
            { group: 7, prefix: "six ", ...six },
            { group: 9090, prefix: "input 2", ...four, what: "5001/udp" },
            { group: 9090, prefix: "input 2", ...four, what: "icmp 8" },
            { group: 9090, prefix: "input policy", ...six },
        ]);
    });
});
