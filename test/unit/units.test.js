/* Customised units: what the files in /etc and /run say about a unit,
 * together with what systemd says
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

import { describeUnits, matches, parseFound, parseShow, readUnitFiles, readUnits } from '../../src/machinedApi/units.ts';

const stub = globalThis.cockpitStub;
beforeEach(() => stub.reset());

const ETC = "/etc/systemd/system";
const RUN = "/run/systemd/system";
const TRANSIENT = "/run/systemd/transient";
const GENERATOR = "/run/systemd/generator";
const DIRS = [{ dir: TRANSIENT, place: "transient" }, { dir: ETC, place: "etc" }, { dir: RUN, place: "run" }, { dir: GENERATOR, place: "generator" }];
const line = (dir, name, type = "f", link = "", size = "10") => [dir, name, type, size, link].join("\t");
const found = (...lines) => parseFound(lines.join("\n") + "\n", DIRS);
const units = (lines, shown = [], vendor = {}) => describeUnits("system", found(...lines), shown, vendor);
const one = (...args) => { const all = units(...args); assert.equal(all.length, 1); return all[0] };

describe("the files", () => {
    test("unit files, drop-ins and masks", () => {
        assert.deepEqual(found(
            line(ETC, "a.service"), line(ETC, "b.service.d", "d"), line(ETC, "b.service.d/10-x.conf"), line(ETC, "c.timer", "l", "/dev/null"),
            line(ETC, "d.service", "f", "", "0"), line(ETC, "service.d/all.conf"),
        ).map(f => [f.unit, f.dropin, f.masks]), [
            ["a.service", false, false], ["b.service", true, false], ["c.timer", false, true], ["d.service", false, true], ["*.service", true, false]]);
    });

    test("what is no file of a unit", () => {
        assert.deepEqual(found(
            line(ETC, "README"), line(ETC, "a.service.bak"), line(ETC, "b.service.d/notes.txt"), line(ETC, "other.d/x.conf"),
            line("/elsewhere", "a.service"), line(ETC, "x.service", "d"),
        ), []);
    });

    test("an alias is none, and a unit that is linked from elsewhere is one", () => {
        assert.deepEqual(found(
            line(ETC, "dbus.service", "l", "/usr/lib/systemd/system/dbus-broker.service"),
            line(ETC, "mine.service", "l", "/srv/units/mine.service"),
        ).map(f => f.unit), ["mine.service"]);
    });
});

test("what systemctl show prints", () => {
    assert.deepEqual(parseShow("Id=a.service\nDescription=A=B\n\nId=b.service\nDescription=\n\n"), [
        { Id: "a.service", Description: "A=B" }, { Id: "b.service", Description: "" }]);
    assert.deepEqual(parseShow(""), []);
});

describe("what was done to a unit", () => {
    test("added, and overridden", () => {
        const added = one([line(ETC, "a.service")], [{ Id: "a.service", FragmentPath: `${ETC}/a.service`, LoadState: "loaded", ActiveState: "failed", DropInPaths: "" }]);
        assert.deepEqual([added.changes, added.places, added.vendor, added.active], [["added"], ["etc"], null, "failed"]);
        const over = one([line(ETC, "a.service")], [{ Id: "a.service", FragmentPath: `${ETC}/a.service`, DropInPaths: "" }], { "a.service": "/usr/lib/systemd/system/a.service" });
        assert.deepEqual([over.changes, over.vendor], [["overridden"], "/usr/lib/systemd/system/a.service"]);
    });

    test("extended, with the files in the order of systemd", () => {
        const unit = one([line(ETC, "a.service.d/20.conf"), line(RUN, "a.service.d/10.conf")], [{
            Id: "a.service",
            FragmentPath: "/usr/lib/systemd/system/a.service",
            DropInPaths: `/usr/lib/systemd/system/service.d/05.conf ${RUN}/a.service.d/10.conf ${ETC}/a.service.d/20\\x20b.conf`,
        }], { "a.service": "/usr/lib/systemd/system/a.service" });
        assert.deepEqual(unit.changes, ["extended"]);
        assert.deepEqual(unit.places, ["etc", "run"]);
        assert.equal(unit.vendor, null);
        assert.deepEqual(unit.files, [
            "/usr/lib/systemd/system/a.service", "/usr/lib/systemd/system/service.d/05.conf", `${RUN}/a.service.d/10.conf`, `${ETC}/a.service.d/20 b.conf`]);
    });

    test("masked", () => {
        const unit = one([line(ETC, "a.service", "l", "/dev/null")], [{ Id: "a.service", LoadState: "masked", FragmentPath: `${ETC}/a.service`, ActiveState: "inactive" }],
                         { "a.service": "/usr/lib/systemd/system/a.service" });
        assert.deepEqual([unit.changes, unit.load, unit.vendor], [["masked"], "masked", "/usr/lib/systemd/system/a.service"]);
    });

    test("transient, and generated", () => {
        const [generated, transient] = units([line(TRANSIENT, "run-1.service"), line(TRANSIENT, "run-1.service.d/50.conf"), line(GENERATOR, "pod.service")],
                                             [{ Id: "pod.service", SourcePath: "/etc/containers/systemd/pod.kube" }]);
        assert.deepEqual(transient.changes, ["transient"]);
        assert.deepEqual([generated.changes, generated.source], [["generated"], "/etc/containers/systemd/pod.kube"]);
    });

    test("a template with its instances, and a drop-in for a whole type", () => {
        const [type, template] = units([line(ETC, "vm@.service.d/x.conf"), line(ETC, "service.d/y.conf")], [
            { Id: "vm@a.service", ActiveState: "active" }, { Id: "vm@b.service", ActiveState: "failed" }, { Id: "vm@c.timer", ActiveState: "active" }, { Id: "vmx.service" },
        ], { "vm@.service": "/usr/lib/systemd/system/vm@.service" });
        assert.deepEqual([type.id, type.files, type.active], ["*.service", [`${ETC}/service.d/y.conf`], ""]);
        assert.deepEqual(template.instances, [{ id: "vm@a.service", active: "active" }, { id: "vm@b.service", active: "failed" }]);
        assert.deepEqual(template.files, ["/usr/lib/systemd/system/vm@.service", `${ETC}/vm@.service.d/x.conf`]);
    });
});

describe("reading them", () => {
    test("systemd is asked about the units that have files, for the system and for the user", async () => {
        stub.user = { ...stub.user, id: 1000, home: "/home/me" };
        stub.onSpawn(argv => {
            if (argv[0] == "systemctl")
                return argv.at(-1).includes("@") ? "Id=vm@1.service\n" : `Id=${argv.at(-1)}\nLoadState=loaded\n`;
            if (argv[2].includes("find "))
                return argv.includes(ETC)
                    ? [line(ETC, "a.service"), line(ETC, "vm@.service"), line(ETC, "service.d/x.conf")].join("\n")
                    : line("/home/me/.config/systemd/user", "mine.service");
            return "";
        });
        assert.deepEqual((await readUnits()).map(u => [u.manager, u.id]), [["system", "*.service"], ["system", "a.service"], ["system", "vm@.service"], ["user", "mine.service"]]);
        const asked = stub.spawns.filter(s => s.argv[0] == "systemctl").map(s => s.argv.filter(arg => !arg.startsWith("--prop")).join(" "));
        assert.deepEqual(asked.sort(), [
            "systemctl --no-pager show -- a.service", "systemctl --no-pager show --all -- vm@?*.service", "systemctl --user --no-pager show -- mine.service"]);
    });

    test("a user without a manager leaves the system", async () => {
        stub.onSpawn(argv => {
            if (argv.includes("--user"))
                return stub.fail({ exit_status: 1, message: "Failed to connect to bus" });
            if (argv[0] == "systemctl")
                return "Id=a.service\n";
            return argv[2].includes("find ") ? [line(ETC, "a.service"), line("/etc/systemd/user", "b.service")].join("\n") : "";
        });
        assert.deepEqual((await readUnits()).map(u => u.id), ["a.service"]);
    });

    test("a file that nobody may read does not hide the others", async () => {
        stub.onSpawn(argv => argv.at(-1) == "/etc/secret" ? stub.fail({ exit_status: 1, message: "Permission denied" }) : "[Unit]\n");
        assert.deepEqual(await readUnitFiles({ manager: "system", files: ["/etc/a", "/etc/secret"] }), [
            { path: "/etc/a", text: "[Unit]\n" }, { path: "/etc/secret", text: "# Permission denied" }]);
    });
});

test("which are shown", () => {
    const unit = (changes = {}) => ({
        manager: "system", id: "web.service", description: "My site", places: ["etc"], files: [`${ETC}/web.service`], source: null, load: "loaded", active: "active", instances: [], ...changes
    });
    const shown = (changes, filter = {}) => matches(unit(changes), { text: "", place: "custom", state: "all", ...filter });
    assert.equal(shown({}), true);
    assert.equal(shown({ places: ["transient"] }), false);
    assert.equal(shown({ places: ["generator"] }), false);
    for (const source of ["/etc/fstab", "/proc/cmdline"])
        assert.equal(shown({ places: ["generator"], source }), false);
    assert.equal(shown({ places: ["generator"], source: "/etc/containers/systemd/a.kube" }), true);
    assert.equal(shown({ places: ["transient"] }, { place: "all" }), true);
    assert.equal(shown({}, { place: "user" }), false);
    assert.equal(shown({ manager: "user", places: ["transient"] }, { place: "user" }), true);
    for (const text of ["WEB", "site", "etc/systemd", " web "])
        assert.equal(shown({}, { text }), true, text);
    assert.equal(shown({}, { text: "other" }), false);
    assert.equal(shown({}, { state: "active" }), true);
    assert.equal(shown({ active: "activating" }, { state: "active" }), true);
    assert.equal(shown({ active: "failed" }, { state: "active" }), false);
    assert.equal(shown({ active: "failed" }, { state: "failed" }), true);
    assert.equal(shown({ active: "inactive", load: "masked" }, { state: "inactive" }), false);
    assert.equal(shown({ active: "inactive", load: "masked" }, { state: "masked" }), true);
    assert.equal(shown({ active: "", instances: [{ id: "a", active: "failed" }] }, { state: "failed" }), true);
});
