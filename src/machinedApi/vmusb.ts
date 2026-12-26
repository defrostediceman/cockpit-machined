/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* USB devices of the host in a virtual machine.
 *
 * systemd-vmspawn has no option for them, so QEMU is asked, by the numbers of
 * the device.  It looks for them every two seconds, so a device that is not
 * there does not keep the VM from starting, and can come and go.
 */

export interface UsbDevice {
    /* vendor and product, such as 46f4:0001 */
    id: string;
    /* the only port where it counts, as the kernel names it, such as 3-1.4; any port without one */
    port?: string | undefined;
}

export interface HostUsbDevice extends UsbDevice {
    port: string;
    name: string;
}

/* Would both take the same device? */
export const usbOverlap = (a: UsbDevice, b: UsbDevice): boolean =>
    a.id == b.id && (!a.port || !b.port || a.port == b.port);

export const usbArgs = (usb: UsbDevice[]): string[] => usb.map(({ id, port }) =>
    `-device usb-host,bus=cockpit-usb.0,vendorid=0x${id.replace(":", ",productid=0x")}` +
    (port ? `,hostbus=${port.replace("-", ",hostport=")}` : ""));

/* What the drop-in of a VM has of these */
export const parseUsb = (dropin: string | null): UsbDevice[] =>
    [...(dropin ?? "").matchAll(/-device usb-host,bus=cockpit-usb\.0,vendorid=0x(\w+),productid=0x(\w+)(?:,hostbus=(\d+),hostport=([\d.]+))?/g)]
            .map(([, vendor, product, bus, path]) => ({ id: `${vendor}:${product}`, ...(bus ? { port: `${bus}-${path}` } : {}) }));

/* What udevadm says: a line of JSON for each device.  QEMU does not take hubs, which are class 9. */
export const parseHostUsb = (output: string): HostUsbDevice[] =>
    output.split("\n").filter(line => line.trim())
            .map(line => JSON.parse(line) as Record<string, string>)
            .filter(d => d.ID_VENDOR_ID && d.ID_MODEL_ID && !d.TYPE?.startsWith("9/"))
            .map(d => ({
                id: `${d.ID_VENDOR_ID}:${d.ID_MODEL_ID}`,
                port: d.SYSNAME,
                // one without a name of its own has its number there
                name: [
                    d.ID_VENDOR != d.ID_VENDOR_ID ? d.ID_VENDOR : d.ID_VENDOR_FROM_DATABASE,
                    d.ID_MODEL != d.ID_MODEL_ID ? d.ID_MODEL : d.ID_MODEL_FROM_DATABASE,
                ].filter(Boolean).join(" ")
                        .replace(/_+/g, " ")
                        .trim() || `${d.ID_VENDOR_ID}:${d.ID_MODEL_ID}`,
            }));
