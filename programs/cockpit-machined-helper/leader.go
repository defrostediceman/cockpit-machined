/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"unsafe"
)

// The package syscall does not have these
const (
	ptraceSeize            = 0x4206
	ptraceInterrupt        = 0x4207
	ptraceSeccompGetFilter = 0x420c
)

// The first process of a container
type leader struct {
	pid  int
	proc string
}

// Not more than 1 MiB: the container can make some of it as long as it likes
func (l leader) read(name string) (string, error) {
	file, err := os.Open(l.proc + name)
	if err != nil {
		return "", err
	}
	defer file.Close()
	text, err := io.ReadAll(io.LimitReader(file, 1<<20))
	return string(text), err
}

func (l leader) status() (map[string]string, error) {
	text, err := l.read("status")
	fields := map[string]string{}
	for line := range strings.Lines(text) {
		name, value, _ := strings.Cut(line, ":")
		fields[name] = strings.TrimSpace(value)
	}
	return fields, err
}

func (l leader) cgroup() (string, error) {
	text, err := l.read("cgroup")
	if err != nil {
		return "", err
	}
	for line := range strings.Lines(text) {
		if group, ok := strings.CutPrefix(strings.TrimSuffix(line, "\n"), "0::/"); ok {
			return "/" + group, nil
		}
	}
	return "", refusal{"the container has no control group"}
}

// Whether it has a namespace that is not that of the host
func (l leader) elsewhere(name string) (bool, error) {
	its, err := os.Stat(l.proc + "ns/" + name)
	if err != nil {
		return false, err
	}
	own, err := os.Stat("/proc/self/ns/" + name)
	return !os.SameFile(its, own), err
}

// Whether it runs another program than its parent, or that is gone
func (l leader) hasStarted() (bool, error) {
	status, err := l.status()
	if err != nil {
		return false, err
	}
	own, err := os.Stat(l.proc + "exe")
	if err == nil {
		var parent fs.FileInfo
		if parent, err = os.Stat("/proc/" + status["PPid"] + "/exe"); err == nil {
			return !os.SameFile(own, parent), nil
		}
	}
	if errors.Is(err, fs.ErrNotExist) {
		return true, nil
	}
	return false, err
}

var environmentName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// Empty when it is not that of root in the container
func (l leader) environment() (map[string]string, error) {
	status, err := l.status()
	if err != nil {
		return nil, err
	}
	var real, uid int
	if _, err := fmt.Sscan(status["Uid"], &real, &uid); err != nil {
		return nil, err
	}
	ids, err := l.read("uid_map")
	if err != nil {
		return nil, err
	}
	isRoot := slices.ContainsFunc(strings.Split(ids, "\n"), func(line string) bool {
		var inside, outside, count int
		_, err := fmt.Sscan(line, &inside, &outside, &count)
		return err == nil && outside <= uid && uid < outside+count && uid-outside+inside == 0
	})
	env := map[string]string{}
	if !isRoot {
		return env, nil
	}
	text, err := l.read("environ")
	for entry := range strings.SplitSeq(text, "\x00") {
		if name, value, ok := strings.Cut(entry, "="); ok && environmentName.MatchString(name) {
			env[name] = value
		}
	}
	return env, err
}

func ptrace(request, pid int, address, data uintptr) (int, syscall.Errno) {
	result, _, errno := syscall.RawSyscall6(syscall.SYS_PTRACE, uintptr(request), uintptr(pid), address, data, 0, 0)
	return int(result), errno
}

func wait(pid, options int) (syscall.WaitStatus, error) {
	for {
		var status syscall.WaitStatus
		if _, err := syscall.Wait4(pid, &status, options, nil); err != syscall.EINTR {
			return status, os.NewSyscallError("wait4", err)
		}
	}
}

// The system call filters of the leader, the oldest first, as they are to be put on again.  The leader stops while they
// are read, which no program of the container sees, and goes on as before.
func (l leader) filters() ([]syscall.SockFprog, error) {
	status, err := l.status()
	if err != nil {
		return nil, err
	}
	switch status["Seccomp"] {
	case "0":
		return nil, nil
	case "2":
	default:
		return nil, refusal{"the container runs in strict seccomp mode"}
	}
	count := status["Seccomp_filters"]
	number, err := strconv.Atoi(count)
	if err != nil {
		return nil, err
	}
	programs, err := l.copyFilters(number)
	if err != nil {
		return nil, err
	}
	if status, err = l.status(); err != nil {
		return nil, err
	}
	if status["Seccomp_filters"] != count {
		return nil, refusal{"the system call filters of the container changed"}
	}
	return programs, nil
}

func (l leader) copyFilters(count int) ([]syscall.SockFprog, error) {
	failed := func(errno syscall.Errno) error {
		return refusal{"cannot read the system call filters: $0", errno.Error()}
	}
	// it only answers the thread that asked first
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if _, errno := ptrace(ptraceSeize, l.pid, 0, 0); errno != 0 {
		return nil, failed(errno)
	}
	// a signal that stopped it before the interrupt did goes on to it
	var signal syscall.Signal
	defer func() { ptrace(syscall.PTRACE_DETACH, l.pid, 0, uintptr(signal)) }()
	if _, errno := ptrace(ptraceInterrupt, l.pid, 0, 0); errno != 0 {
		return nil, failed(errno)
	}
	status, err := wait(l.pid, syscall.WALL)
	if err != nil {
		return nil, err
	}
	if status.Stopped() && status>>16 == 0 {
		signal = status.StopSignal()
	}
	// The oldest comes first, whatever ptrace(2) says: get_nth_filter() of the kernel counts from the oldest.  That is
	// the order to put them on in, for the newest to decide first as it does in there.
	var programs []syscall.SockFprog
	for index := range count {
		size, errno := ptrace(ptraceSeccompGetFilter, l.pid, uintptr(index), 0)
		if errno != 0 {
			return nil, failed(errno)
		}
		filter := make([]syscall.SockFilter, size)
		if got, _ := ptrace(ptraceSeccompGetFilter, l.pid, uintptr(index), uintptr(unsafe.Pointer(&filter[0]))); got != size {
			return nil, refusal{"the system call filters of the container changed"}
		}
		programs = append(programs, syscall.SockFprog{Len: uint16(size), Filter: &filter[0]})
	}
	return programs, nil
}

// Puts this program into its control group, wherever it has moved meanwhile
func (l leader) join() error {
	for range 5 {
		group, err := l.cgroup()
		if err != nil {
			return err
		}
		if slices.Contains(strings.Split(group, "/"), "..") {
			return refusal{"the control group of the container is not accessible"}
		}
		if err := os.WriteFile(cgroups+group+"/cgroup.procs", []byte(strconv.Itoa(os.Getpid())), 0o644); err != nil {
			return err
		}
		if now, err := l.cgroup(); err != nil {
			return err
		} else if now == group {
			return nil
		}
	}
	return refusal{"the control group of the container keeps changing"}
}
