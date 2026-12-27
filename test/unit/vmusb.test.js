/* USB devices of the host in the drop-in of a VM, and what udev says about them */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { parseHostUsb, parseUsb, usbArgs, usbOverlap } from '../../src/machinedApi/vmusb.ts';

const any = { id: "46f4:0001" };
const at = port => ({ ...any, port });

describe("USB devices of a VM", () => {
    test("are read back as they were written", () => {
        const usb = [any, { id: "2e8a:000c", port: "3-1.3.2" }];
        assert.deepEqual(parseUsb(`Environment="X=${usbArgs(usb).join(" ")}"\n`), usb);
        assert.equal(usbArgs([usb[1]])[0], "-device usb-host,bus=cockpit-usb.0,vendorid=0x2e8a,productid=0x000c,hostbus=3,hostport=1.3.2");
        assert.deepEqual(parseUsb(null), []);
    });

    test("overlap when both would take the same device", () => {
        assert.ok(usbOverlap(any, at("2-1")) && usbOverlap(at("2-1"), at("2-1")));
        assert.ok(!usbOverlap(at("2-1"), at("2-2")) && !usbOverlap(any, { id: "46f4:0002" }));
    });
});

test("USB devices of the host are listed with a name, without hubs", () => {
    const line = (SYSNAME, TYPE, ID_VENDOR_ID, ID_MODEL_ID, more) => JSON.stringify({ SYSNAME, TYPE, ID_VENDOR_ID, ID_MODEL_ID, ...more });
    assert.deepEqual(parseHostUsb([
        line("usb1", "9/0/1", "1d6b", "0002"),
        line("1-1", "9/0/2", "05e3", "0610"),
        line("1-1.4", "0/0/0", "2e8a", "000c", { ID_VENDOR: "Raspberry_Pi", ID_MODEL: "Debug_Probe__CMSIS-DAP_" }),
        line("1-2", "224/1/1", "8087", "0aaa", { ID_VENDOR: "8087", ID_MODEL: "0aaa", ID_VENDOR_FROM_DATABASE: "Intel Corp." }),
        line("1-3", "0/0/0", "dead", "beef", { ID_VENDOR: "dead", ID_MODEL: "beef" }),
    ].join("\n\n") + "\n"), [
        { id: "2e8a:000c", port: "1-1.4", name: "Raspberry Pi Debug Probe CMSIS-DAP" },
        { id: "8087:0aaa", port: "1-2", name: "Intel Corp." },
        { id: "dead:beef", port: "1-3", name: "dead:beef" },
    ]);
    assert.deepEqual(parseHostUsb(""), []);
});
