/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The program that reports failures.  It runs here for real, with curl, against a server of this test. */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

const PACKAGING = new URL("../../packaging/", import.meta.url).pathname;
// of "just programs"
const PROGRAM = new URL("../../bin/cockpit-machined-helper", import.meta.url).pathname;
const UNIT = "cockpit-machined-backup.service";

/* Writes down its command line, which every user of a host can read */
const CURL = `
echo "$*" >> "$DIR/curl"
PATH=\${PATH#*:}
exec curl "$@"
`;

describe("the program for notifications", () => {
    let dir, server, address, requests, answers;
    const CONFIG = "root/var/lib/cockpit-machined/notify.json";
    const file = name => path.join(dir, name);
    const run = (command, { args = [], input = "", env = {} } = {}) => new Promise(resolve => {
        const child = spawn(PROGRAM, ["--root", file("root"), "notify", command, ...args],
                            { env: { ...process.env, PATH: file("bin") + ":" + process.env.PATH, DIR: dir, no_proxy: "*", ...env } });
        let [stdout, stderr] = ["", ""];
        child.stdout.on("data", data => { stdout += data });
        child.stderr.on("data", data => { stderr += data });
        child.on("close", status => {
            assert.equal(stderr, "");
            assert.doesNotMatch(stdout, /s3cret|t0ken|p1ng/);
            resolve({ status, answer: stdout ? JSON.parse(stdout) : null });
        });
        // it may refuse and exit before it reads this
        child.stdin.on("error", () => {});
        child.stdin.end(input);
    });
    const setup = (more = {}) => run("setup", { input: JSON.stringify({ address: address + "/s3cret", token: "", good: "", ...more }) });

    beforeEach(async () => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "notify-"));
        fs.mkdirSync(file("bin"));
        for (const [name, script] of Object.entries({ curl: CURL, systemctl: `echo 'Backup of "virtual" \\machines'` }))
            fs.writeFileSync(file("bin/" + name), "#!/bin/sh\n" + script, { mode: 0o755 });
        [requests, answers] = [[], []];
        server = http.createServer((request, response) => {
            let body = "";
            request.on("data", data => { body += data });
            request.on("end", () => {
                requests.push({ method: request.method, url: request.url, headers: request.headers, body });
                response.writeHead(answers.shift() ?? 200, { Location: "/elsewhere" }).end("an answer");
            });
        });
        await new Promise(resolve => { server.listen(0, "127.0.0.1", resolve) });
        address = "http://127.0.0.1:" + server.address().port;
    });
    afterEach(() => { server.close(); fs.rmSync(dir, { recursive: true }) });

    test("without settings nothing is sent, and that is no failure", async () => {
        for (const name of [UNIT, "good"])
            assert.equal((await run("send", { args: [name] })).status, 0);
        assert.deepEqual(await run("status"), { status: 0, answer: null });
        assert.equal((await run("test")).status, 1);
        assert.equal(fs.existsSync(file("curl")), false);
    });

    test("a failure is one sentence with a title, and no secret is in a command line", async () => {
        assert.equal((await setup({ token: 't0ken"\\', good: address + "/p1ng" })).status, 0);
        assert.equal((await run("send", { args: [UNIT], env: { MONITOR_SERVICE_RESULT: "timeout" } })).status, 0);
        const [{ method, url, headers, body }] = requests;
        const host = os.hostname();
        assert.deepEqual([method, url, headers.title, headers.authorization], ["POST", "/s3cret", `${host}: ${UNIT} failed`, 'Bearer t0ken"\\']);
        assert.equal(headers["content-type"], "text/plain; charset=utf-8");
        assert.equal(body, `Backup of "virtual" \\machines failed on ${host} (${UNIT}, timeout).`);
        assert.doesNotMatch(fs.readFileSync(file("curl"), "utf8"), /s3cret|t0ken|p1ng/);
    });

    test("good backups are reported to the second address only, without the token", async () => {
        await setup({ token: "t0ken" });
        assert.equal((await run("send", { args: ["good"] })).status, 0);
        assert.equal(requests.length, 0);
        await setup({ token: "t0ken", good: address + "/p1ng" });
        assert.equal((await run("send", { args: ["good"] })).status, 0);
        assert.deepEqual(requests.map(({ url, headers }) => [url, headers.authorization]), [["/p1ng", undefined]]);
    });

    test("sending is tried again, a test is not, and a redirection is no success", async () => {
        await setup();
        answers = [503, 200];
        assert.equal((await run("send", { args: [UNIT] })).status, 0);
        assert.equal(requests.length, 2);
        answers = [403];
        const refused = await run("test");
        assert.equal(refused.status, 1);
        assert.match(refused.answer.detail, /403/);
        answers = [301];
        assert.match((await run("test")).answer.detail, /301/);
        assert.equal(requests.length, 4);
        assert.deepEqual(await run("test"), { status: 0, answer: null });
    });

    test("the settings are for root only, and only the servers are shown", async () => {
        await setup({ token: "t0ken", good: "https://user:s3cret@hc.example.com/p1ng" });
        assert.equal(fs.statSync(file(CONFIG)).mode & 0o777, 0o600);
        assert.deepEqual((await run("status")).answer, { server: "127.0.0.1", token: true, good: "hc.example.com" });
        await setup();
        assert.deepEqual((await run("status")).answer, { server: "127.0.0.1", token: false, good: null });
        fs.writeFileSync(file(CONFIG + ".cut-off"), "");
        assert.equal((await run("off")).status, 0);
        assert.deepEqual(fs.readdirSync(path.dirname(file(CONFIG))), []);
    });

    test("settings that would become other options of curl are refused", async () => {
        for (const more of [{ address: "" }, { address: "file:///etc/passwd" }, { address: "https://" }, { address: "https://[x/" }, { address: "https://a.example.com/\nupload-file=/etc/shadow" },
            { good: "ftp://a.example.com" }, { token: "a\nb" }, { token: "a b" }])
            assert.equal((await setup(more)).answer.code, "SETTINGS", JSON.stringify(more));
        assert.equal(fs.existsSync(file(CONFIG)), false);
    });
});

test("the units start the program for what has failed", () => {
    const read = name => fs.readFileSync(PACKAGING + name, "utf8");
    assert.match(read("cockpit-machined-notify@.service"), /\nExecStart=\/usr\/libexec\/cockpit-machined-helper notify send %i\n/);
    assert.match(read("cockpit-machined-notify.conf"), /\nOnFailure=cockpit-machined-notify@%n\.service\n/);
});
