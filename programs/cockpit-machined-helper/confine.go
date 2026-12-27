/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"errors"
	"io/fs"
	"os"
	"os/signal"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// The package syscall does not have these
const (
	sigSetmask           = 2
	prSetNoNewPrivs      = 38
	prCapAmbient         = 47
	prCapAmbientClearAll = 4
	seccompModeFilter    = 2
	sysCloseRange        = 436
	capabilityVersion    = 0x20080522
)

// What the shell gets, and all that it takes to give it that, as what does it cannot allocate memory
type confinement struct {
	// opened, 0 when it is that of the host
	user uintptr
	// the others that are not those of the host, that of the mounts last
	namespaces []uintptr
	bounding   uint64
	// the capabilities that are not in there
	dropped    []uintptr
	noNewPrivs bool
	filters    []syscall.SockFprog
	files      syscall.Rlimit
	shells     []program
	env        []*byte

	mask   uint64
	header struct {
		version uint32
		pid     int32
	}
	capabilities [2]struct{ effective, permitted, inheritable uint32 }
	// struct sigaction of the kernel, where the handler comes first
	action [4]uintptr
	status uint32
	// in memory that is shared
	failure *failure
}

type program struct {
	path *byte
	argv []*byte
}

type failure struct {
	step  int
	errno syscall.Errno
}

const (
	confining = iota + 1
	filtering
	starting
)

func (c *confinement) openNamespaces(l leader) error {
	for _, name := range []string{"user", "cgroup", "ipc", "uts", "net", "pid", "time", "mnt"} {
		elsewhere, err := l.elsewhere(name)
		if errors.Is(err, fs.ErrNotExist) || err == nil && !elsewhere {
			if name == "mnt" {
				return refusal{"process $0 is not in a container", strconv.Itoa(l.pid)}
			}
			continue
		}
		if err != nil {
			return err
		}
		fd, err := syscall.Open(l.proc+"ns/"+name, syscall.O_RDONLY|syscall.O_CLOEXEC, 0)
		if err != nil {
			return err
		}
		if name == "user" {
			c.user = uintptr(fd)
		} else {
			c.namespaces = append(c.namespaces, uintptr(fd))
		}
	}
	// In a user namespace of its own the leader is nobody on the host, and neither is the shell once it is in there;
	// without one it has to be root's.
	info, err := os.Stat(l.proc)
	if err == nil && c.user == 0 && info.Sys().(*syscall.Stat_t).Uid != 0 {
		err = refusal{"the container does not run as root"}
	}
	return err
}

func (c *confinement) copyRights(l leader) error {
	status, err := l.status()
	if err != nil {
		return err
	}
	c.noNewPrivs = status["NoNewPrivs"] == "1"
	if c.bounding, err = strconv.ParseUint(status["CapBnd"], 16, 64); err != nil {
		return err
	}
	text, err := os.ReadFile("/proc/sys/kernel/cap_last_cap")
	if err != nil {
		return err
	}
	last, err := strconv.ParseUint(strings.TrimSpace(string(text)), 10, 6)
	if err != nil {
		return err
	}
	for capability := range uintptr(last) + 1 {
		if c.bounding>>capability&1 == 0 {
			c.dropped = append(c.dropped, capability)
		}
	}
	c.filters, err = l.filters()
	return err
}

func (c *confinement) findShells(l leader) error {
	env, err := l.environment()
	if err != nil {
		return err
	}
	if _, ok := env["PATH"]; !ok {
		env["PATH"] = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}
	env["TERM"] = "xterm-256color"
	var words []string
	for name, value := range env {
		words = append(words, name+"="+value)
	}
	slices.Sort(words)
	if c.env, err = syscall.SlicePtrFromStrings(words); err != nil {
		return err
	}
	for _, name := range []string{"bash", "sh"} {
		argv, err := syscall.SlicePtrFromStrings([]string{name})
		if err != nil {
			return err
		}
		for directory := range strings.SplitSeq(env["PATH"], ":") {
			if strings.HasPrefix(directory, "/") {
				path, err := syscall.BytePtrFromString(directory + "/" + name)
				if err != nil {
					return err
				}
				c.shells = append(c.shells, program{path, argv})
			}
		}
	}
	return nil
}

// Runs a shell and returns its exit code.
//
// Only a process with one thread can enter a user or a time namespace, and a program in Go has more.  Namespaces,
// capabilities and filters are also those of a thread, and what os/exec starts shares the memory of all of them until it
// is another program, which gives the container the time to change this one.  So a copy of this process does it, with
// one thread and memory of its own.  Nothing of Go works in there but system calls.
func (c *confinement) run() (int, error) {
	shared, err := syscall.Mmap(-1, 0, os.Getpagesize(), syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED|syscall.MAP_ANONYMOUS)
	if err != nil {
		return 0, os.NewSyscallError("mmap", err)
	}
	c.failure = (*failure)(unsafe.Pointer(&shared[0]))
	c.header.version = capabilityVersion

	// no handler of Go runs in the copy
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	all := ^uint64(0)
	syscall.RawSyscall6(syscall.SYS_RT_SIGPROCMASK, sigSetmask, uintptr(unsafe.Pointer(&all)), uintptr(unsafe.Pointer(&c.mask)), 8, 0, 0)
	child, _, errno := syscall.RawSyscall6(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0, 0, 0, 0, 0)
	if child == 0 && errno == 0 {
		c.enter()
	}
	// they are for the shell
	signal.Ignore(syscall.SIGINT, syscall.SIGQUIT, syscall.SIGTSTP, syscall.SIGTTOU)
	syscall.RawSyscall6(syscall.SYS_RT_SIGPROCMASK, sigSetmask, uintptr(unsafe.Pointer(&c.mask)), 0, 8, 0, 0)
	if errno != 0 {
		return 0, os.NewSyscallError("clone", errno)
	}

	status, err := wait(int(child), 0)
	if err != nil {
		return 0, err
	}
	switch c.failure.step {
	case confining:
		return 0, c.failure.errno
	case filtering:
		return 0, refusal{"cannot apply the system call filters: $0", c.failure.errno.Error()}
	case starting:
		return 0, refusal{"the container has no shell"}
	}
	if status.Signaled() {
		return 128 + int(status.Signal()), nil
	}
	return status.ExitStatus(), nil
}

// From here on nothing may allocate memory, let the stack grow or panic.

//go:nosplit
//go:norace
func (c *confinement) enter() {
	// the user namespace first, the mount namespace last: its root is the working directory from then on
	if c.user != 0 {
		c.must(sysSetns, c.user, 0)
	}
	for _, capability := range c.dropped {
		c.must(syscall.SYS_PRCTL, syscall.PR_CAPBSET_DROP, capability)
	}
	c.must(syscall.SYS_PRCTL, prCapAmbient, prCapAmbientClearAll)
	if c.noNewPrivs {
		c.must(syscall.SYS_PRCTL, prSetNoNewPrivs, 1)
	}
	for _, namespace := range c.namespaces {
		c.must(sysSetns, namespace, 0)
	}
	c.must(syscall.SYS_SETGROUPS, 0, 0)
	c.must(syscall.SYS_SETGID, 0, 0)
	c.must(syscall.SYS_SETUID, 0, 0)
	c.must(syscall.SYS_CAPGET, uintptr(unsafe.Pointer(&c.header)), uintptr(unsafe.Pointer(&c.capabilities)))
	for i := range c.capabilities {
		mask := uint32(c.bounding >> (32 * i))
		c.capabilities[i].effective &= mask
		c.capabilities[i].permitted &= mask
		c.capabilities[i].inheritable = 0
	}
	c.must(syscall.SYS_CAPSET, uintptr(unsafe.Pointer(&c.header)), uintptr(unsafe.Pointer(&c.capabilities)))

	// what the runtime of Go has open, and its handlers of signals: this process holds back all signals, but the shell does not
	c.must(sysCloseRange, 3, uintptr(^uint32(0)))
	for signal := uintptr(1); signal <= 64; signal++ {
		syscall.RawSyscall6(syscall.SYS_RT_SIGACTION, signal, 0, uintptr(unsafe.Pointer(&c.action)), 8, 0, 0)
		if c.action[0] > 1 {
			c.action = [4]uintptr{}
			syscall.RawSyscall6(syscall.SYS_RT_SIGACTION, signal, uintptr(unsafe.Pointer(&c.action)), 0, 8, 0, 0)
		}
	}
	c.must(syscall.SYS_SETRLIMIT, syscall.RLIMIT_NOFILE, uintptr(unsafe.Pointer(&c.files)))

	for i := range c.filters {
		errno := setFilter(&c.filters[i])
		if errno == syscall.EACCES {
			// without CAP_SYS_ADMIN only with "no new privileges"
			c.must(syscall.SYS_PRCTL, prSetNoNewPrivs, 1)
			errno = setFilter(&c.filters[i])
		}
		if errno != 0 {
			c.fail(filtering, errno)
		}
	}

	// the child is in the PID namespace, where the container can get at it
	child := c.must(syscall.SYS_CLONE, uintptr(syscall.SIGCHLD), 0)
	if child == 0 {
		syscall.RawSyscall6(syscall.SYS_RT_SIGPROCMASK, sigSetmask, uintptr(unsafe.Pointer(&c.mask)), 0, 8, 0, 0)
		for i := range c.shells {
			syscall.RawSyscall(syscall.SYS_EXECVE, uintptr(unsafe.Pointer(c.shells[i].path)), uintptr(unsafe.Pointer(&c.shells[i].argv[0])), uintptr(unsafe.Pointer(&c.env[0])))
		}
		c.fail(starting, 0)
	}
	c.must(syscall.SYS_WAIT4, child, uintptr(unsafe.Pointer(&c.status)))
	if signal := c.status & 0x7f; signal != 0 {
		exit(128 + uintptr(signal))
	}
	exit(uintptr(c.status >> 8 & 0xff))
}

//go:nosplit
//go:norace
func setFilter(filter *syscall.SockFprog) syscall.Errno {
	_, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, syscall.PR_SET_SECCOMP, seccompModeFilter, uintptr(unsafe.Pointer(filter)))
	return errno
}

//go:nosplit
//go:norace
func (c *confinement) must(call, a, b uintptr) uintptr {
	result, _, errno := syscall.RawSyscall6(call, a, b, 0, 0, 0, 0)
	if errno != 0 {
		c.fail(confining, errno)
	}
	return result
}

//go:nosplit
//go:norace
func (c *confinement) fail(step int, errno syscall.Errno) {
	c.failure.step, c.failure.errno = step, errno
	exit(1)
}

//go:nosplit
//go:norace
func exit(status uintptr) {
	for {
		syscall.RawSyscall(syscall.SYS_EXIT_GROUP, status, 0, 0)
	}
}
