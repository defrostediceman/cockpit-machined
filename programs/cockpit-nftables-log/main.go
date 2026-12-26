/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

// Reads groups of NFLOG from the kernel for the Firewall page, which runs it while it is open,
// and prints one line of JSON, a list, for what arrives at a time.
package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/netip"
	"os"
	"strconv"
	"syscall"
	"time"
	"unsafe"
)

const (
	rowsPerSecond = 50
	// of each packet: up to the ports at most
	copied = 128

	// of linux/netfilter/nfnetlink_log.h
	nfulnlPacket = 4 << 8
	nfulnlConfig = 4<<8 | 1
	nfulaHeader  = 1
	nfulaIn      = 4
	nfulaOut     = 5
	nfulaPayload = 9
	nfulaPrefix  = 10
	nfulaCfgCmd  = 1
	nfulaCfgMode = 2
	cfgCmdBind   = 1
	copyPacket   = 2

	// the package syscall does not have it
	solNetlink = 270
)

var (
	host    = binary.NativeEndian
	network = binary.BigEndian

	protocols = map[byte]string{1: "icmp", 2: "igmp", 6: "tcp", 17: "udp", 47: "gre", 50: "esp", 51: "ah", 58: "icmpv6", 112: "vrrp", 132: "sctp"}
)

type packet struct {
	Time   int64    `json:"time"`
	Group  uint16   `json:"group"`
	Prefix string   `json:"prefix"`
	Links  []string `json:"links"`
	From   string   `json:"from,omitempty"`
	To     string   `json:"to,omitempty"`
	What   string   `json:"what"`
}

func address(data []byte) string {
	ip, _ := netip.AddrFromSlice(data)
	return ip.String()
}

// What is known of a packet, as far as it is there
func (p *packet) read(kind uint16, data []byte) {
	var protocol byte
	// the ports are in the first fragment
	first := true
	switch kind {
	case syscall.ETH_P_IP:
		p.What = "ip"
		if len(data) < 20 || data[0]>>4 != 4 {
			return
		}
		p.From, p.To = address(data[12:16]), address(data[16:20])
		protocol, first = data[9], network.Uint16(data[6:])&0x1fff == 0
		data = data[min(int(data[0]&15)*4, len(data)):]
	case syscall.ETH_P_IPV6:
		p.What = "ip6"
		if len(data) < 40 || data[0]>>4 != 6 {
			return
		}
		p.From, p.To = address(data[8:24]), address(data[24:40])
		protocol, data = data[6], data[40:]
		// the headers of options, routing and fragments
		for first && (protocol == 0 || protocol == 43 || protocol == 44 || protocol == 60) {
			if len(data) < 8 {
				return
			}
			size := int(data[1])*8 + 8
			if protocol == 44 {
				size, first = 8, network.Uint16(data[2:])&0xfff8 == 0
			}
			protocol, data = data[0], data[min(size, len(data)):]
		}
	case syscall.ETH_P_ARP:
		p.What = "arp"
		return
	default:
		p.What = fmt.Sprintf("0x%04x", kind)
		return
	}

	name := protocols[protocol]
	if name == "" {
		name = fmt.Sprintf("protocol %d", protocol)
	}
	p.What = name
	switch protocol {
	case 6, 17, 132:
		if first && len(data) >= 4 {
			p.What = fmt.Sprintf("%d/%s", network.Uint16(data[2:]), name)
		}
	case 1, 58:
		if first && len(data) >= 1 {
			p.What = fmt.Sprintf("%s %d", name, data[0])
		}
	}
}

func attributes(data []byte) map[uint16][]byte {
	found := map[uint16][]byte{}
	for len(data) >= 4 {
		size := int(host.Uint16(data))
		if size < 4 || size > len(data) {
			break
		}
		found[host.Uint16(data[2:])&0x3fff] = data[4:size]
		data = data[min((size+3)&^3, len(data)):]
	}
	return found
}

func link(log int, value []byte) string {
	// struct ifreq
	request := struct {
		name  [syscall.IFNAMSIZ]byte
		index uint32
		_     [20]byte
	}{index: network.Uint32(value)}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, uintptr(log), syscall.SIOCGIFNAME, uintptr(unsafe.Pointer(&request))); errno != 0 {
		return fmt.Sprintf("#%d", request.index)
	}
	name, _, _ := bytes.Cut(request.name[:], []byte{0})
	return string(name)
}

// Binds to a group and has the start of each packet sent.  Only an error is answered.
func bind(log int, group uint16) error {
	m := host.AppendUint32(nil, 40)
	m = host.AppendUint16(m, nfulnlConfig)
	m = host.AppendUint16(m, syscall.NLM_F_REQUEST)
	m = host.AppendUint32(m, uint32(group))
	m = host.AppendUint32(m, 0)
	m = append(m, 0, 0)
	m = network.AppendUint16(m, group)

	m = host.AppendUint16(m, 5)
	m = host.AppendUint16(m, nfulaCfgCmd)
	m = append(m, cfgCmdBind, 0, 0, 0)

	m = host.AppendUint16(m, 10)
	m = host.AppendUint16(m, nfulaCfgMode)
	m = network.AppendUint32(m, copied)
	m = append(m, copyPacket, 0, 0, 0)
	return syscall.Sendto(log, m, 0, &syscall.SockaddrNetlink{Family: syscall.AF_NETLINK})
}

func run(groups []string) error {
	log, err := syscall.Socket(syscall.AF_NETLINK, syscall.SOCK_RAW, syscall.NETLINK_NETFILTER)
	if err != nil {
		return err
	}
	// what is too much is lost without an error
	if err := syscall.SetsockoptInt(log, solNetlink, syscall.NETLINK_NO_ENOBUFS, 1); err != nil {
		return err
	}
	for _, arg := range groups {
		group, err := strconv.ParseUint(arg, 10, 16)
		if err != nil {
			return err
		}
		if err := bind(log, uint16(group)); err != nil {
			return err
		}
	}

	out := json.NewEncoder(os.Stdout)
	buffer := make([]byte, 1<<17)
	var second int64
	room := 0
	for {
		n, _, err := syscall.Recvfrom(log, buffer, 0)
		if err != nil {
			return err
		}
		messages, err := syscall.ParseNetlinkMessage(buffer[:n])
		if err != nil {
			return err
		}
		now := time.Now().Unix()
		if now != second {
			second, room = now, rowsPerSecond
		}
		var rows []any
		for _, message := range messages {
			switch message.Header.Type {
			case syscall.NLMSG_ERROR:
				errno := syscall.Errno(-int32(host.Uint32(message.Data)))
				// the sequence number is the group.  EPERM: another program reads it.
				if errno != syscall.EPERM {
					return fmt.Errorf("NFLOG group %d: %w", message.Header.Seq, errno)
				}
				rows = append(rows, map[string]any{"busy": message.Header.Seq})
			case nfulnlPacket:
				if room == 0 {
					continue
				}
				room--
				if room == 0 {
					rows = append(rows, map[string]any{"time": now, "missed": true})
					continue
				}
				found := attributes(message.Data[4:])
				p := packet{
					Time: now, Group: network.Uint16(message.Data[2:]),
					Prefix: string(bytes.TrimRight(found[nfulaPrefix], "\x00")), Links: []string{},
				}
				for _, kind := range []uint16{nfulaIn, nfulaOut} {
					if value := found[kind]; value != nil {
						p.Links = append(p.Links, link(log, value))
					}
				}
				p.read(network.Uint16(found[nfulaHeader]), found[nfulaPayload])
				rows = append(rows, p)
			}
		}
		if rows != nil {
			if err := out.Encode(rows); err != nil {
				return err
			}
		}
	}
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
