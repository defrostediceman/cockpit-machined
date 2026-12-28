/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// The network of a container that runs a program and no operating system: "network NAME", for its unit.  Nothing in such
// a container sets up the link that systemd-nspawn gives it, and its programs may not.  A systemd-networkd of its own
// does, in the network namespace of the container, with a fixed address or one from DHCP or IPv6 router advertisements.
// The unit has empty directories for its files, and hides the system bus, where that of the host has the name.

const (
	networkd      = "/usr/lib/systemd/systemd-networkd"
	networkdState = "/run/systemd/netif"
	networkConfig = `[Match]
Name=host0

[DHCPv4]
ClientIdentifier=mac
SendHostname=no

[Network]
`
	// before each line of a fixed address, in the settings of the container
	networkMark = "# cockpit-machined-network="
)

// The package syscall does not have these
const (
	sysOpenat2     = 437
	resolveNoXdev  = 0x01
	resolveNoMagic = 0x02
	resolveNoLinks = 0x04
	resolveInRoot  = 0x10
)

func network(ctx context.Context, args []string) (any, error) {
	container, err := leaderOf(args[0])
	if err != nil {
		return nil, err
	}
	private, err := container.elsewhere("net")
	if err != nil {
		return nil, err
	}
	if !private {
		return nil, errors.New("the container shares the network of the host")
	}
	settings, err := os.ReadFile(nspawn + "/" + args[0] + ".nspawn")
	if err != nil {
		return nil, err
	}
	if err := os.WriteFile("/etc/systemd/network/00-container.network", []byte(networkConfig+chosenAddress(string(settings))), 0o644); err != nil {
		return nil, err
	}
	// install knows the users of the system that only systemd knows
	if err := exec.CommandContext(ctx, "install", "-d", "-o", "systemd-network", "-g", "systemd-network", networkdState,
		"/run/systemd/report", "/run/systemd/resolve.hook", "/var/lib/systemd/network").Run(); err != nil {
		return nil, fmt.Errorf("install: %w", err)
	}

	service := exec.CommandContext(ctx, "nsenter", "--net="+container.proc+"ns/net", networkd)
	service.Stdout, service.Stderr = os.Stdout, os.Stderr
	service.Cancel = func() error { return service.Process.Signal(syscall.SIGTERM) }
	if err := service.Start(); err != nil {
		return nil, err
	}
	ended := make(chan error, 1)
	go func() { ended <- service.Wait() }()

	written := ""
	for {
		select {
		case err := <-ended:
			if ctx.Err() != nil {
				return exitStatus(0), nil
			}
			return exitStatus(0), err
		case <-time.After(time.Second):
		}
		state, _ := os.ReadFile(networkdState + "/state")
		if resolvers := resolversIn(string(state)); resolvers != "" && resolvers != written {
			written = resolvers
			if err := container.writeResolvers(resolvers); err != nil {
				fmt.Fprintln(os.Stderr, "the DNS servers are not in /etc/resolv.conf of the container:", err)
			}
		}
	}
}

// What [Network] says about the address: the fixed one of the settings, or DHCP
func chosenAddress(settings string) string {
	fixed := ""
	for line := range strings.Lines(settings) {
		if setting, ok := strings.CutPrefix(line, networkMark); ok {
			fixed += setting
		}
	}
	if fixed == "" {
		return "DHCP=yes\n"
	}
	return fixed
}

func leaderOf(name string) (leader, error) {
	text, err := os.ReadFile(machines + "/" + name)
	if err != nil {
		return leader{}, err
	}
	for line := range strings.Lines(string(text)) {
		if pid, ok := strings.CutPrefix(strings.TrimSpace(line), "LEADER="); ok {
			return leader{proc: "/proc/" + pid + "/"}, nil
		}
	}
	return leader{}, errors.New("the container has no first process")
}

// A resolv.conf with the DNS servers in the state of networkd; empty without any
func resolversIn(state string) string {
	resolvers := ""
	for line := range strings.Lines(state) {
		if servers, ok := strings.CutPrefix(strings.TrimSpace(line), "DNS="); ok {
			for _, server := range strings.Fields(servers) {
				address, _, _ := strings.Cut(server, "#")
				resolvers += "nameserver " + address + "\n"
			}
		}
	}
	return resolvers
}

func openat2(directory int, name string, flags, resolve uint64) (int, error) {
	path, err := syscall.BytePtrFromString(name)
	if err != nil {
		return -1, err
	}
	how := struct{ flags, mode, resolve uint64 }{flags | syscall.O_CLOEXEC, 0, resolve}
	fd, _, errno := syscall.Syscall6(sysOpenat2, uintptr(directory), uintptr(unsafe.Pointer(path)), uintptr(unsafe.Pointer(&how)), unsafe.Sizeof(how), 0, 0)
	if errno != 0 {
		return -1, errno
	}
	return int(fd), nil
}

// The container can have links anywhere in the way, which are followed as it would.  What is mounted on /etc or on the
// file is somebody else's and stays as it is.
func (l leader) writeResolvers(text string) error {
	base, err := os.Open(l.proc + "root")
	if err != nil {
		return err
	}
	defer base.Close()
	directory, err := openat2(int(base.Fd()), "etc", syscall.O_RDONLY|syscall.O_DIRECTORY, resolveInRoot|resolveNoXdev|resolveNoMagic)
	if err != nil {
		return err
	}
	defer syscall.Close(directory)
	// a rename would take a mount out of the way
	present, err := openat2(directory, "resolv.conf", syscall.O_RDONLY|syscall.O_NONBLOCK, resolveNoXdev|resolveNoLinks)
	if err == nil {
		syscall.Close(present)
	} else if errors.Is(err, syscall.EXDEV) {
		return err
	}
	var owner syscall.Stat_t
	if err := syscall.Fstat(directory, &owner); err != nil {
		return err
	}

	const temporary = ".resolv.conf.cockpit-machined"
	syscall.Unlinkat(directory, temporary)
	fd, err := syscall.Openat(directory, temporary, syscall.O_WRONLY|syscall.O_CREAT|syscall.O_EXCL|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0o644)
	if err != nil {
		return err
	}
	file := os.NewFile(uintptr(fd), temporary)
	_, err = file.WriteString(text)
	err = errors.Join(err, file.Chmod(0o644), file.Chown(int(owner.Uid), int(owner.Gid)), file.Close())
	if err == nil {
		err = syscall.Renameat(directory, temporary, directory, "resolv.conf")
	}
	if err != nil {
		syscall.Unlinkat(directory, temporary)
	}
	return err
}
