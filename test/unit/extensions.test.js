/* Extensions of the system: what is there by the word of systemd and of its
 * directories, which of them it merges, and the scripts that change them, run
 * for real in a temporary directory with stand-ins for the programs of systemd.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
    checkForUpdate, componentOf, downloadExtension, extensionNameFor, filesOf, isPending, maskDurations, mismatch, parseListing,
    parseRelease, readComponents, readExtensions, refreshExtensions, removeExtension, turnOff, turnOn, updateComponent,
    validExtensionName, validExtensionUrl, versionOf,
} from '../../src/machinedApi/extensions.ts';

const stub = globalThis.cockpitStub;
beforeEach(() => stub.reset());

const OS = 'NAME="Fedora Linux"\nID=fedora\nVERSION_ID=45\n';
const status = (...names) => JSON.stringify([
    { hierarchy: "/opt", extensions: [], since: null },
    { hierarchy: "/usr", extensions: names, since: names.length ? 1000000000 : null },
]);
const listing = (entries, { sysext = status(), confext = status(), marks = "", machine = "x86_64" } = {}) =>
    [machine, OS, sysext, confext, marks, "", ...entries.flat()].map(field => field + "\x1e").join("");
const entry = (cls, file, kind = "raw", { target = file, changed = "900.5" } = {}) => [cls, file, target, kind, "4096", changed];

const extension = (changes = {}) => ({
    class: "sysext",
    name: "tools",
    path: "/var/lib/extensions/tools.raw",
    target: "/var/lib/extensions/tools.raw",
    type: "raw",
    size: 1,
    changed: 900,
    masks: [],
    merged: false,
    release: { ID: "fedora", VERSION_ID: "45" },
    ...changes,
});
const host = { os: parseRelease(OS), architecture: "x86-64" };
const store = (changes = {}) => ({ host, extensions: [], since: { sysext: 1000, confext: null }, ...changes });

describe("what is there", () => {
    test("a release file", () => {
        assert.deepEqual(parseRelease('ID=fedora\n# no\nNAME="Fedora \\"Linux\\""\nX=\'a b\'\nbad line\n'), { ID: "fedora", NAME: 'Fedora "Linux"', X: "a b" });
    });

    test("extensions with their state", () => {
        const { extensions, since, host } = parseListing(listing([
            entry("sysext", "/var/lib/extensions/tools.raw", "raw", { target: "/var/lib/extensions.d/tools-1.2-fc45.raw" }),
            entry("sysext", "/var/lib/extensions/debug", "directory"),
            entry("confext", "/var/lib/confexts/site.raw"),
        ], { sysext: status("tools") }));
        assert.deepEqual(extensions.map(e => [e.class, e.name, e.type, e.merged]), [
            ["sysext", "debug", "directory", false], ["confext", "site", "raw", false], ["sysext", "tools", "raw", true]]);
        assert.equal(versionOf(extensions[2]), "1.2-fc45");
        assert.equal(versionOf(extensions[0]), null);
        assert.deepEqual(since, { sysext: 1000, confext: null });
        assert.equal(host.architecture, "x86-64");
    });

    test("an empty directory that comes first is a mask, and one that comes later is not", () => {
        const { extensions } = parseListing(listing([
            entry("sysext", "/etc/extensions/tools", "empty"),
            entry("sysext", "/run/extensions/tools", "empty"),
            entry("sysext", "/var/lib/extensions/tools.raw"),
            entry("sysext", "/run/extensions/other.raw"),
            entry("sysext", "/var/lib/extensions/other", "empty"),
            entry("sysext", "/etc/extensions/nothing", "empty"),
        ]));
        assert.deepEqual(extensions.map(e => [e.name, e.path, e.masks]), [
            ["other", "/run/extensions/other.raw", []],
            ["tools", "/var/lib/extensions/tools.raw", ["/etc/extensions/tools", "/run/extensions/tools"]],
        ]);
    });

    test("the first of a name counts, and one that is gone is still merged", () => {
        const { extensions } = parseListing(listing([
            entry("sysext", "/etc/extensions/tools.raw"), entry("sysext", "/var/lib/extensions/tools"),
            entry("sysext", "/var/lib/extensions/v.raw.v"),
        ], { sysext: status("gone") }));
        assert.deepEqual(extensions.map(e => [e.name, e.path, e.merged, e.size]), [
            ["gone", null, true, null], ["tools", "/etc/extensions/tools.raw", false, 4096], ["v", "/var/lib/extensions/v.raw.v", false, null]]);
    });

    test("an image is looked into once, for as long as it is the same", async () => {
        let changed = "900.5";
        stub.onSpawn(argv => {
            if (argv[0] == "systemd-dissect")
                return JSON.stringify({ sysextRelease: ["ID=fedora", "VERSION_ID=45"] });
            return listing([entry("sysext", "/var/lib/extensions/once.raw", "raw", { changed })]);
        });
        const looks = () => stub.spawns.filter(s => s.argv[0] == "systemd-dissect").length;
        assert.deepEqual((await readExtensions()).extensions[0].release, { ID: "fedora", VERSION_ID: "45" });
        await readExtensions();
        assert.equal(looks(), 1);
        changed = "901";
        await readExtensions();
        assert.equal(looks(), 2);
    });

    test("an image that nobody may look into is no reason to fail", async () => {
        stub.onSpawn(argv => argv[0] == "systemd-dissect"
            ? stub.fail({ problem: "access-denied" })
            : listing([entry("sysext", "/var/lib/extensions/closed.raw")]));
        const { extensions } = await readExtensions();
        assert.equal(extensions[0].release, null);
        assert.equal(mismatch(extensions[0], host), null);
        assert.equal(isPending(extensions[0], store()), false);
    });
});

test("the time of a merge into a writable layer is that of the mark of systemd", () => {
    const read = marks => {
        const found = parseListing(listing([entry("sysext", "/var/lib/extensions/tools.raw", "raw", { changed: "1500" })], { sysext: status("tools"), marks }));
        return [found.since.sysext, isPending(found.extensions[0], found)];
    };
    assert.deepEqual(read(""), [1000, true]);
    assert.deepEqual(read("1400.5\n1600.25\n"), [1600.25, false]);
    assert.equal(parseListing(listing([], { marks: "1600\n" })).since.sysext, null);
});

describe("does it fit the host", () => {
    const fits = (release, os = host.os, cls = "sysext") => mismatch(extension({ class: cls, release }), { ...host, os }) === null;

    test("by the rules of systemd", () => {
        assert.equal(fits({ ID: "fedora", VERSION_ID: "45" }), true);
        assert.equal(fits({ ID: "fedora", VERSION_ID: "44" }), false);
        assert.equal(fits({ ID: "fedora" }), false);
        assert.equal(fits({ ID: "debian", VERSION_ID: "45" }), false);
        assert.equal(fits({ ID: "_any" }), true);
        assert.equal(fits({}), false);
        assert.equal(fits({ VERSION_ID: "45" }), false);
        assert.equal(fits({ ID: "rhel", VERSION_ID: "10" }, { ID: "centos", ID_LIKE: "rhel fedora", VERSION_ID: "10" }), true);
        assert.equal(fits({ ID: "arch" }, { ID: "arch" }), true);
    });

    test("the architecture, the scope and the level", () => {
        assert.equal(fits({ ID: "_any", ARCHITECTURE: "arm64" }), false);
        assert.equal(fits({ ID: "_any", ARCHITECTURE: "x86-64" }), true);
        assert.equal(fits({ ID: "_any", ARCHITECTURE: "_any" }), true);
        assert.equal(fits({ ID: "_any", SYSEXT_SCOPE: "initrd portable" }), false);
        assert.equal(fits({ ID: "_any", SYSEXT_SCOPE: "initrd system" }), true);
        const leveled = { ID: "fedora", VERSION_ID: "45", SYSEXT_LEVEL: "2" };
        assert.equal(fits({ ID: "fedora", SYSEXT_LEVEL: "2" }, leveled), true);
        assert.equal(fits({ ID: "fedora", VERSION_ID: "45", SYSEXT_LEVEL: "1" }, leveled), false);
        assert.equal(fits({ ID: "fedora", SYSEXT_LEVEL: "2" }, leveled, "confext"), false);
    });
});

test("what a refresh would change", () => {
    const pending = changes => isPending(extension(changes), store());
    assert.equal(pending({}), true);
    assert.equal(pending({ merged: true }), false);
    assert.equal(pending({ merged: true, changed: 1001 }), true);
    assert.equal(pending({ masks: ["/etc/extensions/tools"] }), false);
    assert.equal(pending({ masks: ["/etc/extensions/tools"], merged: true }), true);
    assert.equal(pending({ release: { ID: "debian" } }), false);
    assert.equal(pending({ path: null, merged: true }), true);
});

test("for how long one can be turned off", () => {
    const durations = (cls, file) => maskDurations(extension({ class: cls, path: file }));
    assert.deepEqual(durations("sysext", "/var/lib/extensions/tools.raw"), ["permanent", "boot"]);
    assert.deepEqual(durations("sysext", "/run/extensions/tools.raw"), ["permanent"]);
    assert.deepEqual(durations("sysext", "/etc/extensions/tools.raw"), []);
    assert.deepEqual(durations("confext", "/usr/lib/confexts/tools.raw"), ["boot"]);
    assert.deepEqual(durations("sysext", null), []);
});

test("which files go away with one", () => {
    const files = (file, target = file, cls = "sysext") => filesOf(extension({ class: cls, path: file, target }));
    assert.deepEqual(files("/var/lib/extensions/a.raw"), ["/var/lib/extensions/a.raw"]);
    assert.deepEqual(files("/var/lib/extensions/a.raw", "/var/lib/extensions.d/a-1.raw"), ["/var/lib/extensions/a.raw", "/var/lib/extensions.d/a-1.raw"]);
    assert.deepEqual(files("/etc/extensions/a.raw", "/home/me/a.raw"), ["/etc/extensions/a.raw"]);
    assert.deepEqual(files("/etc/extensions/a", "/usr/share/a"), ["/etc/extensions/a"]);
    assert.deepEqual(files("/usr/lib/confexts/a.raw", undefined, "confext"), []);
});

test("names and addresses", () => {
    assert.equal(extensionNameFor("https://h/x/cockpit-machined-0.15.1-fc45.raw"), "cockpit-machined");
    assert.equal(extensionNameFor("https://h/tools_v2.raw.xz?x=1"), "tools");
    assert.equal(extensionNameFor("https://h/tools.raw"), "tools");
    assert.equal(extensionNameFor(""), "");
    for (const [name, ok] of [["tools", true], ["a.b-c_1", true], ["", false], ["-x", false], [".x", false], ["a/b", false], ["a b", false]])
        assert.equal(validExtensionName(name), ok, name);
    for (const [url, ok] of [["https://h/a.raw", true], ["http://h/a", true], ["file:///a.raw", false], ["--force", false], ["https://h", false], ["https://h/a b", false]])
        assert.equal(validExtensionUrl(url), ok, url);
});

describe("updates", () => {
    const json = value => JSON.stringify(value);

    test("the components that keep an extension of the host", async () => {
        stub.onSpawn(argv => {
            const at = argv.indexOf("-C");
            if (at < 0)
                return json({ default: true, components: ["tools", "other", "empty", "broken"] });
            assert.equal(argv.includes("--offline"), true);
            const name = argv[at + 1];
            if (name == "broken")
                return stub.fail({ exit_status: 1 });
            if (argv[at + 3] == "--offline")
                return json({ all: name == "empty" ? [] : ["1.3", "1.2"] });
            if (argv[at + 3] == "1.3")
                return json({ partial: true, contents: [{ path: "/var/lib/extensions.d/.sysupdate.partial.tools-1.3.raw" }] });
            return json({ partial: false, contents: [{ path: name == "tools" ? "/var/lib/extensions.d/tools-1.2.raw" : "/boot/other" }] });
        });
        const managed = extension({ target: "/var/lib/extensions.d/tools-1.2.raw" });
        const components = await readComponents([managed, extension()]);
        assert.deepEqual(components, [{ name: "tools", version: "1.2", files: ["/var/lib/extensions.d/tools-1.2.raw"], partial: true }]);
        assert.equal(componentOf(managed, components), components[0]);
        assert.equal(componentOf(extension(), components), undefined);
    });

    test("a host without systemd-sysupdate has none", async () => {
        stub.onSpawn(() => stub.fail({ problem: "not-found" }));
        assert.deepEqual(await readComponents([extension()]), []);
    });
});

/* The scripts, with the directories of the host in a temporary one */
describe("changes", () => {
    let dir;
    let log;
    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "cmtest-ext-"));
        log = path.join(dir, "log");
        fs.writeFileSync(log, "");
        for (const d of ["bin", "run", "var/lib/extensions", "var/lib/extensions.d", "etc"])
            fs.mkdirSync(path.join(dir, d), { recursive: true });
        stub.onSpawn((argv, options) => {
            assert.equal(options.superuser, "require");
            const local = argv.map(arg => arg.replace(/(^|[\s"'>=])\/(etc|run|var|usr\/lib\/systemd)\//g, (_m, before, top) => `${before}${dir}/${top}/`));
            const { status, stderr, stdout } = spawnSync(local[0], local.slice(1), { encoding: "utf8", env: { PATH: `${dir}/bin:${process.env.PATH}` } });
            return status == 0 ? stdout : stub.fail({ exit_status: status, message: stderr.trim() });
        });
        program("bin/systemd-sysext");
        program("bin/systemd-confext");
        program("usr/lib/systemd/systemd-sysupdate");
        program("usr/lib/systemd/systemd-pull", 'shift $(($# - 1)); touch "$ROOT/var/lib/extensions/$1.raw"');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    const at = file => path.join(dir, file);
    const calls = () => fs.readFileSync(log, "utf8").trim()
            .split("\n");
    function program(file, body = "") {
        fs.mkdirSync(path.dirname(at(file)), { recursive: true });
        fs.writeFileSync(at(file), `#!/bin/sh\nROOT=${dir}\necho "$(basename "$0") $*" >> ${log}\n${body}\n`, { mode: 0o755 });
    }
    const installed = (changes = {}) => {
        fs.writeFileSync(at("var/lib/extensions/tools.raw"), "");
        return extension({ target: at("var/lib/extensions/tools.raw"), ...changes });
    };

    test("off for good, off until the next boot, and on again", async () => {
        const tools = installed();
        await turnOff(tools, "permanent");
        assert.deepEqual(fs.readdirSync(at("etc/extensions/tools")), []);
        await turnOff(tools, "boot");
        assert.deepEqual(fs.readdirSync(at("run/extensions/tools")), []);
        await turnOn({ ...tools, masks: ["/etc/extensions/tools", "/run/extensions/tools"] });
        assert.equal(fs.existsSync(at("etc/extensions/tools")), false);
        assert.equal(fs.existsSync(at("run/extensions/tools")), false);
        assert.deepEqual(calls(), Array(3).fill("systemd-sysext refresh"));
        assert.equal(fs.existsSync(at("var/lib/extensions/tools.raw")), true);
    });

    test("what systemd does not take is undone", async () => {
        program("bin/systemd-sysext", "echo too deep >&2; exit 1");
        const tools = installed();
        await assert.rejects(turnOff(tools, "permanent"), /too deep/);
        assert.equal(fs.existsSync(at("etc/extensions/tools")), false);
        fs.mkdirSync(at("etc/extensions/tools"), { recursive: true });
        await assert.rejects(turnOn({ ...tools, masks: ["/etc/extensions/tools"] }), /too deep/);
        assert.equal(fs.existsSync(at("etc/extensions/tools")), true);
    });

    test("something of that name in the way is left alone", async () => {
        fs.mkdirSync(at("etc/extensions/tools/usr"), { recursive: true });
        await assert.rejects(turnOff(installed(), "permanent"), /changed in the meantime/);
        assert.equal(fs.existsSync(at("etc/extensions/tools/usr")), true);
        // and so is one that is not a mask any more
        await assert.rejects(turnOn(installed({ masks: ["/etc/extensions/tools"] })));
        assert.equal(fs.existsSync(at("etc/extensions/tools/usr")), true);
    });

    test("a configuration extension cannot be turned off for good", async () => {
        await assert.rejects(turnOff(extension({ class: "confext", path: "/var/lib/confexts/tools.raw" }), "permanent"), /cannot be turned off/);
        assert.equal(stub.spawns.length, 0);
    });

    test("one that is removed takes its image and its masks along, and nothing else", async () => {
        const image = at("var/lib/extensions.d/tools-1.raw");
        fs.writeFileSync(image, "");
        fs.writeFileSync(at("var/lib/extensions.d/other-1.raw"), "");
        fs.symlinkSync("../extensions.d/tools-1.raw", at("var/lib/extensions/tools.raw"));
        fs.mkdirSync(at("etc/extensions/tools"), { recursive: true });
        const tools = extension({ target: "/var/lib/extensions.d/tools-1.raw", masks: ["/etc/extensions/tools"] });
        await removeExtension(tools);
        assert.deepEqual(fs.readdirSync(at("var/lib/extensions")), []);
        assert.deepEqual(fs.readdirSync(at("var/lib/extensions.d")), ["other-1.raw"]);
        assert.equal(fs.existsSync(at("etc/extensions/tools")), false);
        assert.deepEqual(calls(), ["systemd-sysext refresh"]);
    });

    test("one that was updated since is not removed", async () => {
        fs.writeFileSync(at("var/lib/extensions.d/tools-2.raw"), "");
        fs.symlinkSync("../extensions.d/tools-2.raw", at("var/lib/extensions/tools.raw"));
        await assert.rejects(removeExtension(extension({ target: "/var/lib/extensions.d/tools-1.raw" })), /changed in the meantime/);
        assert.equal(fs.existsSync(at("var/lib/extensions/tools.raw")), true);
    });

    test("part of the system cannot be removed", async () => {
        await assert.rejects(removeExtension(extension({ class: "confext", path: "/usr/lib/confexts/a.raw", target: "/usr/lib/confexts/a.raw" })), /part of the system/);
        assert.equal(stub.spawns.length, 0);
    });

    test("a download is verified, and merged", async () => {
        await downloadExtension("https://h/tools-1.raw", "tools", "sysext", "signature");
        assert.deepEqual(calls(), [
            "systemd-pull raw --class=sysext --verify=signature --keep-download=no https://h/tools-1.raw#signature tools", "systemd-sysext refresh"]);
        await assert.rejects(downloadExtension("https://h/tools-1.raw", "tools", "sysext", "signature"), /with this name already exists/);
        await assert.rejects(downloadExtension("--force", "x", "sysext", "signature"), /cannot be downloaded/);
        assert.equal(calls().length, 2);
    });

    test("a download that fails is not merged", async () => {
        program("usr/lib/systemd/systemd-pull", "printf 'Pulling\\nGot 3%%\\nNo signature\\nbad signature\\nExiting.\\n' >&2; exit 1");
        await assert.rejects(downloadExtension("https://h/tools-1.raw", "tools", "sysext", "signature"), { message: "No signature\nbad signature" });
        assert.equal(calls().length, 1);
    });

    test("an update is merged, and a failed one is told", async () => {
        const component = { name: "tools", version: "1", files: [], partial: false };
        await updateComponent(component, ["sysext", "confext"]);
        assert.deepEqual(calls(), ["systemd-sysupdate -C tools update", "systemd-sysext refresh", "systemd-confext refresh"]);
        await updateComponent({ ...component, partial: true }, ["sysext"]);
        assert.deepEqual(calls().slice(3), ["systemd-sysupdate -C tools vacuum", "systemd-sysupdate -C tools update", "systemd-sysext refresh"]);
        program("usr/lib/systemd/systemd-sysupdate", "echo no network >&2; exit 3");
        await assert.rejects(updateComponent(component, ["sysext"]), /no network/);
        assert.equal(calls().at(-1), "systemd-sysext refresh");
    });

    test("one change at a time", async () => {
        program("bin/flock", "exit 1");
        await assert.rejects(refreshExtensions("sysext"), /still running/);
        assert.equal(calls().some(call => call.startsWith("systemd-")), false);
    });
});

test("a check for updates tells none from a failure", async () => {
    const component = { name: "tools", version: "1", files: [] };
    const answers = async body => {
        stub.reset();
        stub.onSpawn(argv => {
            const script = argv[2].replace(/\/usr\/lib\/systemd\/systemd-sysupdate -C "\$1" check-new --json=short/, body);
            const { status, stdout } = spawnSync("sh", ["-c", script, "sh", "tools"], { encoding: "utf8" });
            return status == 0 ? stdout : stub.fail({ exit_status: status });
        });
        return await checkForUpdate(component);
    };
    assert.equal(await answers(`echo '{"available":"2"}'`), "2");
    assert.equal(await answers(`echo '{"available":null}'; exit 1`), null);
    await assert.rejects(answers("exit 1"));
});
