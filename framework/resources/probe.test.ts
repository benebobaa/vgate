import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  appProcesses,
  containerScript,
  countEstablished,
  countLsofFds,
  countLsofTcp,
  countPsThreads,
  descendants,
  hostProber,
  isPortForwarder,
  listeningInode,
  parseContainerSample,
  parseCpuTime,
  parsePs,
  parseStat,
  parseStatus,
} from './probe.ts';

// /proc/net/tcp: a listener on 8080 (0x1F90), a client's keep-alive to it, the app's connection to a database on
// 5432 (0x1538) from an ephemeral port, and one in TIME_WAIT (06).
const TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 3610 1 0000000000000000 100 0 0 10 0
   1: 0200000A:1F90 0100000A:D4F2 01 00000000:00000000 02:000A1B2C 00000000  1000        0 3611 1 0000000000000000 20 4 30 10 -1
   2: 0200000A:A1B2 0300000A:1538 01 00000000:00000000 02:000A1B2C 00000000  1000        0 3612 1 0000000000000000 20 4 30 10 -1
   3: 0200000A:A1B4 0300000A:1538 06 00000000:00000000 03:00001770 00000000     0        0 0 3 0000000000000000`;
// /proc/net/tcp6: a v6 listener on 9090 (0x2382), a keep-alive to it, and an outbound connection to 6379 (0x18EB).
const TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:2382 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 4610 1 0000000000000000 100 0 0 10 0
   1: 0000000000000000FFFF00000200000A:2382 0000000000000000FFFF00000100000A:C350 01 00000000:00000000 00:00000000 00000000     0        0 4611 1 0000000000000000 20 4 30 10 -1
   2: 0000000000000000FFFF00000200000A:C351 0000000000000000FFFF00000400000A:18EB 01 00000000:00000000 00:00000000 00000000     0        0 4612 1 0000000000000000 20 4 30 10 -1`;

const stat = (pid: number, comm: string, state: string, ppid: number, utime: number, stime: number) =>
  `${pid} (${comm}) ${state} ${ppid} ${pid} ${pid} 0 -1 4194560 3039 31 47 0 ${utime} ${stime} 0 0 20 0 7 0 471959 429199360 13007`;

describe('/proc parsing', () => {
  it('reads utime and stime after the last parenthesis, whatever the command name holds', () => {
    assert.deepEqual(parseStat(stat(7, 'evil) (name', 'S', 1, 120, 30)), {
      state: 'S',
      ppid: 1,
      session: 7,
      utime: 120,
      stime: 30,
    });
    assert.deepEqual(parseStat(stat(8, 'a b) R 99 (c', 'R', 7, 5, 6)), {
      state: 'R',
      ppid: 7,
      session: 8,
      utime: 5,
      stime: 6,
    });
    assert.equal(parseStat('garbage'), undefined);
  });

  it('reads VmRSS, Threads and PPid from status; a zombie has no VmRSS', () => {
    assert.deepEqual(parseStatus('Name:\tnode\nPPid:\t1\nVmRSS:\t  52208 kB\nThreads:\t7\n'), {
      ppid: 1,
      rssKb: 52208,
      threads: 7,
    });
    assert.deepEqual(parseStatus('Name:\tdefunct\nState:\tZ (zombie)\nPPid:\t1\nThreads:\t1\n'), {
      ppid: 1,
      threads: 1,
    });
  });

  it('counts the established connections the app opened, not the clients keep-alive to a port it listens on', () => {
    assert.equal(countEstablished(TCP), 1);
    assert.equal(countEstablished(TCP6), 1);
    assert.equal(countEstablished(`${TCP}\n${TCP6}`), 2);
    // A listening port the table does not show (the app's port given explicitly) is excluded as well.
    const withoutListener = TCP.split('\n')
      .filter((l) => !l.includes(' 0A '))
      .join('\n');
    assert.equal(countEstablished(withoutListener), 2);
    assert.equal(countEstablished(withoutListener, [8080]), 1);
  });

  it("on a host, counts only the sockets of the app's processes", () => {
    assert.equal(countEstablished(`${TCP}\n${TCP6}`, [], new Set(['3612'])), 1);
    assert.equal(countEstablished(`${TCP}\n${TCP6}`, [], new Set(['9999'])), 0);
    assert.equal(listeningInode(TCP, 8080), '3610');
    assert.equal(listeningInode(TCP6, 9090), '4610');
    assert.equal(listeningInode(TCP, 1234), undefined);
  });

  it('finds a process tree from (pid, ppid) pairs', () => {
    const pairs: Array<[number, number]> = [
      [10, 1],
      [11, 10],
      [12, 11],
      [20, 1],
    ];
    assert.deepEqual(descendants(pairs, 10).sort(), [10, 11, 12]);
    assert.deepEqual(descendants(pairs, 20), [20]);
  });

  it("counts a double-forked helper by the root's session, unless that session is vgate's own", () => {
    const rows = [
      { pid: 10, ppid: 1, session: 10 }, // the app, its own session (started detached)
      { pid: 11, ppid: 10, session: 10 },
      { pid: 30, ppid: 1, session: 10 }, // a helper that double-forked: reparented to init, same session
      { pid: 40, ppid: 1, session: 40 }, // something else
      { pid: 50, ppid: 1, session: 50 }, // vgate
    ];
    assert.deepEqual(appProcesses(rows, 10, 50).sort(), [10, 11, 30]);
    // An app in vgate's own session: only its tree, never vgate's other processes.
    assert.deepEqual(appProcesses(rows, 10, 10).sort(), [10, 11]);
  });

  it('knows the port forwarders of container runtimes, which measure nothing of the app', () => {
    for (const name of [
      'docker-proxy',
      'com.docker.backend',
      'vpnkit-bridge',
      'OrbStack Helper',
      'rootlessport',
      'slirp4netns',
      'gvproxy',
    ])
      assert.equal(isPortForwarder(name), true, name);
    for (const name of ['node', 'java', 'server', 'python3.12', 'orders-api'])
      assert.equal(isPortForwarder(name), false, name);
  });
});

describe('the probe container', () => {
  const output = (body: string[], net = `${TCP}\n${TCP6}`, end = true) =>
    ['VGATE-PROBE 1', 'CLK 100', 'SELF 13 18', ...body, 'NET', net, ...(end ? ['END'] : [])].join('\n');

  it('sums every app process and leaves out its own: the sleeper, the exec shell and what that shell started', () => {
    const text = output([
      `P 1 0 52208 7 19 ${stat(1, 'node', 'S', 0, 8, 22)}`,
      `P 30 1 10240 3 6 ${stat(30, 'worker) (x', 'S', 1, 50, 20)}`,
      `P 13 0 132 1 3 ${stat(13, 'sleep', 'S', 0, 0, 0)}`,
      `P 18 0 2388 1 3 ${stat(18, 'sh', 'R', 0, 0, 0)}`,
      `P 19 18 900 1 3 ${stat(19, 'cat', 'R', 18, 0, 0)}`,
      `P 40 1 - 1 - ${stat(40, 'gone', 'Z', 1, 0, 0)}`,
    ]);
    assert.deepEqual(parseContainerSample(text, [8080], 5), {
      at: 5,
      rssBytes: (52208 + 10240) * 1024,
      fds: 25,
      tcp: 2,
      threads: 10,
      cpuSeconds: 1,
    });
  });

  it('marks what it could not read as unmeasured, never as zero', () => {
    const unreadableFds = output([`P 1 0 52208 7 - ${stat(1, 'node', 'S', 0, 8, 22)}`]);
    assert.equal(parseContainerSample(unreadableFds, [8080]).fds, null);
    assert.equal(parseContainerSample(unreadableFds, [8080]).rssBytes, 52208 * 1024);
    const cut = output([`P 1 0 52208 7 19 ${stat(1, 'node', 'S', 0, 8, 22)}`], TCP, false);
    assert.equal(parseContainerSample(cut, [8080]).tcp, null);
    // /proc/net/tcp unreadable: unmeasured, not "no connections".
    const failed = output([`P 1 0 52208 7 19 ${stat(1, 'node', 'S', 0, 8, 22)}`], 'NETFAIL');
    assert.equal(parseContainerSample(failed, [8080]).tcp, null);
    const v6failed = output([`P 1 0 52208 7 19 ${stat(1, 'node', 'S', 0, 8, 22)}`], `${TCP}\nNETFAIL`);
    assert.equal(parseContainerSample(v6failed, [8080]).tcp, null);
    // IPv6 disabled (no tcp6 table): IPv4's alone is the answer.
    assert.equal(parseContainerSample(output([`P 1 0 1 1 1 ${stat(1, 'node', 'S', 0, 1, 1)}`], TCP), [8080]).tcp, 1);
    const nothing = parseContainerSample('OCI runtime exec failed', [8080], 9);
    assert.deepEqual(nothing, { at: 9, rssBytes: null, fds: null, tcp: null, threads: null, cpuSeconds: null });
  });

  it('uses the clock rate the container reports, 100 when it cannot tell', () => {
    const body = [`P 1 0 1 1 1 ${stat(1, 'node', 'S', 0, 150, 100)}`];
    assert.equal(parseContainerSample(output(body).replace('CLK 100', 'CLK 250'), []).cpuSeconds, 1);
    assert.equal(parseContainerSample(output(body).replace('CLK 100', 'CLK -'), []).cpuSeconds, 2.5);
  });

  it('runs only shell builtins inside the process loop (a fork would be counted)', () => {
    const loop = containerScript().split('for d in /proc/[0-9]*; do')[1].split('\ndone\n')[0];
    // `$((n+1))` is arithmetic, a builtin; `$(cmd)`, backticks and pipes fork.
    assert.doesNotMatch(loop, /\$\((?!\()|`|(?<!\|)\|(?!\|)/);
  });
});

describe('the host probe', () => {
  it('refuses to sample a port forwarder: the app is in a container, and says how to measure it', async () => {
    const probe = await hostProber({ port: 8080, pid: process.pid, processName: () => 'docker-proxy' });
    assert.equal(probe.kind, 'none');
    assert.match(probe.problem ?? '', /docker-proxy.*Declare environment: in service.yaml/s);
    assert.deepEqual(
      { ...(await probe.sample()), at: 0 },
      {
        at: 0,
        rssBytes: null,
        fds: null,
        tcp: null,
        threads: null,
        cpuSeconds: null,
      },
    );
  });
});

describe('ps and lsof parsing (macOS hosts)', () => {
  it('reads cpu time in the formats ps prints', () => {
    assert.equal(parseCpuTime('0:01.52'), 1.52);
    assert.equal(parseCpuTime('12:03.00'), 723);
    assert.equal(parseCpuTime('01:02:03'), 3723);
    assert.equal(parseCpuTime('2-00:00:01'), 172801);
    assert.equal(parseCpuTime('n/a'), undefined);
  });

  it('sums rss and cpu over the processes, unmeasured when a line is unreadable', () => {
    assert.deepEqual(parsePs('  52208   0:01.50\n  1024   0:00.50\n'), { rssKb: 53232, cpuSeconds: 2 });
    assert.deepEqual(parsePs('  52208   ?\n'), { rssKb: 52208, cpuSeconds: null });
    assert.deepEqual(parsePs(''), { rssKb: null, cpuSeconds: null });
  });

  it('counts threads under the header', () => {
    const ps = `USER   PID   TT  %CPU STAT PRI     STIME     UTIME COMMAND
bene  4242 s000   0.0 S    31T   0:00.01   0:00.05 node server.js
      4242         0.0 S    31T   0:00.00   0:00.00
      4242         0.0 S    31T   0:00.00   0:00.00
`;
    assert.equal(countPsThreads(ps), 3);
    assert.equal(countPsThreads(''), null);
  });

  it('counts numbered descriptors only, and outbound connections only', () => {
    assert.equal(countLsofFds('p4242\nfcwd\nftxt\nf0\nf1\nf2\nf23\n'), 4);
    const tcp =
      'p4242\nf21\nn127.0.0.1:8090->127.0.0.1:50123\nf22\nn127.0.0.1:50999->127.0.0.1:5432\nf23\nn[::1]:51000->[::1]:6379\n';
    assert.equal(countLsofTcp(tcp, [8090]), 2);
    assert.equal(countLsofTcp('', [8090]), 0);
  });
});
