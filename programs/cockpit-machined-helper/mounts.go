/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"fmt"
	"os"
	"runtime"
	"syscall"
	"unsafe"
)

// The package syscall does not have these
const (
	sysOpenTree        = 428
	sysMoveMount       = 429
	openTreeClone      = 1
	moveMountEmptyPath = 4
)

var (
	sysSetns = map[string]uintptr{"amd64": 308, "arm64": 268}[runtime.GOARCH]
	// AT_FDCWD
	here = ^uintptr(99)
)

// Mounts here what a process has mounted on a file.
//
// With ReadOnlyPaths= or the like in its unit it has mounts of its own.  The kernel only copies them from within, and
// "mount --bind" of a path below /proc/PID/root silently takes the file of this side.
func fetchMount(pid int32, file string) error {
	there, err := os.Open(fmt.Sprintf("/proc/%d/ns/mnt", pid))
	if err != nil {
		return err
	}
	defer there.Close()
	tree, err := copyMount(there, file)
	if err != nil {
		return err
	}
	defer syscall.Close(tree)
	var empty byte
	name, _ := syscall.BytePtrFromString(file)
	if _, _, errno := syscall.Syscall6(sysMoveMount, uintptr(tree), uintptr(unsafe.Pointer(&empty)), here, uintptr(unsafe.Pointer(name)), moveMountEmptyPath, 0); errno != 0 {
		return os.NewSyscallError("move_mount", errno)
	}
	return nil
}

// Only one thread goes there, and it ends with its goroutine as that keeps it
func copyMount(namespace *os.File, file string) (tree int, err error) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		runtime.LockOSThread()
		// a thread that shares its working directory with others cannot change its mount namespace
		if err = syscall.Unshare(syscall.CLONE_FS); err != nil {
			return
		}
		if _, _, errno := syscall.Syscall(sysSetns, namespace.Fd(), syscall.CLONE_NEWNS, 0); errno != 0 {
			err = os.NewSyscallError("setns", errno)
			return
		}
		name, _ := syscall.BytePtrFromString(file)
		fd, _, errno := syscall.Syscall(sysOpenTree, here, uintptr(unsafe.Pointer(name)), openTreeClone|syscall.O_CLOEXEC)
		if errno != 0 {
			err = os.NewSyscallError("open_tree", errno)
		}
		tree = int(fd)
	}()
	<-done
	return tree, err
}
