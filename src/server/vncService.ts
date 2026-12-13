import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { serverLogger } from './logger';
import { vmAudioService } from './audioService';

export interface VncDesktopStatus {
  available: boolean;
  running: boolean;
  vmId: string;
  host: string;
  port: number;
  display: string;
  homeDir: string;
  desktop: string;
  binary: string | null;
  error?: string;
}

export interface VncDesktopSlot {
  vmId: string;
  displayNum: number;
  display: string;
  port: number;
  homeDir: string;
  xServerProc: ChildProcess | null;
  wmProc: ChildProcess | null;
  desktopConfigured: boolean;
}

const DEFAULT_VNC_DISPLAY = ':1';
const DEFAULT_VNC_PORT = 5901;
const MIN_DISPLAY_NUM = 1;
const MAX_DISPLAY_NUM = 64;

export class VncDesktopService {
  private slots: Map<string, VncDesktopSlot> = new Map();
  private startingPromises: Map<string, Promise<VncDesktopStatus>> = new Map();
  private allocQueue: Promise<unknown> = Promise.resolve();
  private binaryPath: string | null = null;
  private wrapperConfigured = false;

  constructor() {
    this.binaryPath = this.detectVncServerBinary();
  }

  public detectVncServerBinary(): string | null {
    const candidates = ['/usr/bin/Xtigervnc', '/usr/bin/Xvnc', '/usr/local/bin/Xvnc'];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  public getHomeDirForVm(vmId = 'vm-moon-win-01'): string {
    const safeId = vmAudioService.sanitizeVmId(vmId);
    return path.resolve(process.cwd(), 'data/homes', safeId);
  }

  public getVncSlot(vmId: string): VncDesktopSlot | undefined {
    return this.slots.get(vmId);
  }

  public async isPortOpen(port = DEFAULT_VNC_PORT, host = '127.0.0.1', timeoutMs = 400): Promise<boolean> {
    return new Promise((resolve) => {
      const sock = new net.Socket();
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        resolve(ok);
      };
      sock.setTimeout(timeoutMs);
      sock.once('connect', () => done(true));
      sock.once('timeout', () => done(false));
      sock.once('error', () => done(false));
      sock.connect(port, host);
    });
  }

  private getDisplayOwnerFile(displayNum: number): string {
    return `/tmp/moon-vnc-display-${displayNum}.owner`;
  }

  private readDisplayOwner(displayNum: number): string | null {
    try {
      const file = this.getDisplayOwnerFile(displayNum);
      if (!fs.existsSync(file)) return null;
      return fs.readFileSync(file, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  private writeDisplayOwner(displayNum: number, vmId: string): void {
    try {
      fs.writeFileSync(this.getDisplayOwnerFile(displayNum), `${vmId}\n`, 'utf8');
    } catch {
      // non-fatal
    }
  }

  private removeDisplayOwner(displayNum: number, expectedVmId?: string): void {
    try {
      const file = this.getDisplayOwnerFile(displayNum);
      if (!fs.existsSync(file)) return;
      if (expectedVmId) {
        const cur = this.readDisplayOwner(displayNum);
        if (cur && cur !== expectedVmId) return;
      }
      fs.unlinkSync(file);
    } catch {
      // ignore
    }
  }

  private cleanStaleXLock(displayNum: number): void {
    const lockFile = `/tmp/.X${displayNum}-lock`;
    const sockFile = `/tmp/.X11-unix/X${displayNum}`;
    try {
      if (fs.existsSync(lockFile)) {
        const pidStr = fs.readFileSync(lockFile, 'utf8').trim();
        const pid = Number(pidStr);
        let alive = false;
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
            alive = true;
          } catch {
            alive = false;
          }
        }
        if (!alive) {
          fs.unlinkSync(lockFile);
          if (fs.existsSync(sockFile)) {
            fs.unlinkSync(sockFile);
          }
        }
      }
    } catch {
      // ignore stale lock cleanup warnings
    }
  }

  private ensureChromiumWrapper(): void {
    if (this.wrapperConfigured) return;
    this.wrapperConfigured = true;
    try {
      const wrapperPath = '/usr/local/bin/chromium-desktop';
      if (fs.existsSync('/usr/bin/chromium')) {
        fs.writeFileSync(
          wrapperPath,
          `#!/bin/sh
EXTRA_AUDIO=""
if ! pgrep -x pulseaudio >/dev/null 2>&1; then
  EXTRA_AUDIO="--alsa-output-device=default"
fi
exec /usr/bin/chromium --no-sandbox --disable-dev-shm-usage --no-first-run --test-type $EXTRA_AUDIO "$@"
`,
          { mode: 0o755 }
        );
      }

      const sysChromiumDesktop = '/usr/share/applications/chromium.desktop';
      if (fs.existsSync(sysChromiumDesktop) && fs.existsSync(wrapperPath)) {
        const raw = fs.readFileSync(sysChromiumDesktop, 'utf8');
        const patched = raw.replace(/^Exec=\/usr\/bin\/chromium/gm, 'Exec=/usr/local/bin/chromium-desktop');
        if (patched !== raw) {
          fs.writeFileSync(sysChromiumDesktop, patched, 'utf8');
        }
      }
    } catch (err) {
      serverLogger.warn('noVNC', `Chromium desktop wrapper setup notice: ${err}`);
    }
  }

  private ensureXfwmNoCompositor(homeDir: string): void {
    try {
      const xfconfDir = path.join(homeDir, '.config', 'xfce4', 'xfconf', 'xfce-perchannel-xml');
      const xfwmXml = path.join(xfconfDir, 'xfwm4.xml');
      if (!fs.existsSync(xfwmXml)) {
        fs.mkdirSync(xfconfDir, { recursive: true });
        fs.writeFileSync(
          xfwmXml,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfwm4" version="1.0">
  <property name="general" type="empty">
    <property name="use_compositing" type="bool" value="false"/>
  </property>
</channel>
`,
          'utf8'
        );
      }
    } catch {
      // non-fatal
    }
  }

  public configureXfceDesktopEnvironment(homeDir: string, force = false): void {
    this.ensureChromiumWrapper();

    try {
      fs.mkdirSync(homeDir, { recursive: true });

      const xfceConfigDir = path.join(homeDir, '.config', 'xfce4');
      const localHelpersDir = path.join(homeDir, '.local', 'share', 'xfce4', 'helpers');
      fs.mkdirSync(xfceConfigDir, { recursive: true });
      fs.mkdirSync(localHelpersDir, { recursive: true });

      const helperFile = path.join(localHelpersDir, 'moon-chromium.desktop');
      if (force || !fs.existsSync(helperFile)) {
        fs.writeFileSync(
          helperFile,
          `[Desktop Entry]
Version=1.0
Type=X-XFCE-Helper
Name=Chromium Web Browser
StartupNotify=false
Icon=chromium
X-XFCE-Binaries=chromium-desktop;chromium;
X-XFCE-Category=WebBrowser
X-XFCE-Commands=/usr/local/bin/chromium-desktop %s;
X-XFCE-CommandsWithParameter=/usr/local/bin/chromium-desktop %s;
`,
          'utf8'
        );
      }

      const helpersRc = path.join(xfceConfigDir, 'helpers.rc');
      if (force || !fs.existsSync(helpersRc)) {
        fs.writeFileSync(
          helpersRc,
          `WebBrowser=moon-chromium
FileManager=Thunar
TerminalEmulator=xfce4-terminal
`,
          'utf8'
        );
      }

      const xfconfDir = path.join(xfceConfigDir, 'xfconf', 'xfce-perchannel-xml');
      fs.mkdirSync(xfconfDir, { recursive: true });
      const shortcutsXmlPath = path.join(xfconfDir, 'xfce4-keyboard-shortcuts.xml');
      if (force || !fs.existsSync(shortcutsXmlPath) || !fs.readFileSync(shortcutsXmlPath, 'utf8').includes('xfce4-taskmanager')) {
        fs.writeFileSync(
          shortcutsXmlPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-keyboard-shortcuts" version="1.0">
  <property name="commands" type="empty">
    <property name="custom" type="empty">
      <property name="override" type="bool" value="true"/>
      <property name="F2" type="string" value="xfce4-appfinder --collapsed"/>
      <property name="F3" type="string" value="xfce4-appfinder"/>
      <property name="F4" type="string" value="xfce4-terminal"/>
      <property name="&lt;Alt&gt;F1" type="string" value="xfce4-popup-applicationsmenu"/>
      <property name="&lt;Alt&gt;F2" type="string" value="xfce4-appfinder --collapsed"/>
      <property name="&lt;Alt&gt;F3" type="string" value="xfce4-appfinder"/>
      <property name="Super_L" type="string" value="xfce4-popup-applicationsmenu"/>
      <property name="&lt;Primary&gt;&lt;Shift&gt;Escape" type="string" value="xfce4-taskmanager"/>
      <property name="&lt;Primary&gt;&lt;Alt&gt;t" type="string" value="xfce4-terminal"/>
      <property name="&lt;Primary&gt;&lt;Alt&gt;b" type="string" value="/usr/local/bin/chromium-desktop"/>
      <property name="&lt;Primary&gt;&lt;Alt&gt;f" type="string" value="thunar"/>
      <property name="Print" type="string" value="xfce4-screenshooter"/>
    </property>
  </property>
</channel>
`,
          'utf8'
        );
      }

      const desktopDir = path.join(homeDir, 'Desktop');
      fs.mkdirSync(desktopDir, { recursive: true });

      const launchers: Array<{ file: string; name: string; exec: string; icon: string; comment: string; bin: string }> = [
        {
          file: 'chromium-browser.desktop',
          name: 'Chromium Browser',
          exec: '/usr/local/bin/chromium-desktop',
          icon: 'chromium',
          comment: 'Browse the web with Chromium (Audio supported)',
          bin: '/usr/bin/chromium',
        },
        {
          file: 'task-manager.desktop',
          name: 'Task Manager',
          exec: 'xfce4-taskmanager',
          icon: 'utilities-system-monitor',
          comment: 'View processes, CPU & memory (Ctrl+Shift+Esc)',
          bin: '/usr/bin/xfce4-taskmanager',
        },
        {
          file: 'app-finder.desktop',
          name: 'All Applications (F3)',
          exec: 'xfce4-appfinder',
          icon: 'system-search',
          comment: 'Search and run installed applications (F2 / F3)',
          bin: '/usr/bin/xfce4-appfinder',
        },
        {
          file: 'mousepad.desktop',
          name: 'Text Editor',
          exec: 'mousepad',
          icon: 'accessories-text-editor',
          comment: 'Edit code and configuration files',
          bin: '/usr/bin/mousepad',
        },
        {
          file: 'engrampa.desktop',
          name: 'Archive Manager',
          exec: 'engrampa',
          icon: 'accessories-archiver',
          comment: 'Extract and create ZIP, TAR, and 7z archives',
          bin: '/usr/bin/engrampa',
        },
        {
          file: 'galculator.desktop',
          name: 'Calculator',
          exec: 'galculator',
          icon: 'accessories-calculator',
          comment: 'Scientific and desktop calculator',
          bin: '/usr/bin/galculator',
        },
        {
          file: 'ristretto.desktop',
          name: 'Image Viewer',
          exec: 'ristretto',
          icon: 'multimedia-photo-viewer',
          comment: 'Open and inspect images',
          bin: '/usr/bin/ristretto',
        },
        {
          file: 'terminal.desktop',
          name: 'Terminal (F4)',
          exec: 'xfce4-terminal',
          icon: 'utilities-terminal',
          comment: 'Open command-line terminal',
          bin: '/usr/bin/xfce4-terminal',
        },
      ];

      for (const item of launchers) {
        if (!fs.existsSync(item.bin)) continue;
        const dest = path.join(desktopDir, item.file);
        if (force || !fs.existsSync(dest)) {
          fs.writeFileSync(
            dest,
            `[Desktop Entry]
Version=1.0
Type=Application
Name=${item.name}
Comment=${item.comment}
Exec=${item.exec}
Icon=${item.icon}
Terminal=false
StartupNotify=true
`,
            { mode: 0o755 }
          );
        }
      }

      const desktopXmlPath = path.join(xfconfDir, 'xfce4-desktop.xml');
      if (force || !fs.existsSync(desktopXmlPath)) {
        fs.writeFileSync(
          desktopXmlPath,
          `<?xml version="1.0" encoding="UTF-8"?>
<channel name="xfce4-desktop" version="1.0">
  <property name="desktop-icons" type="empty">
    <property name="style" type="int" value="2"/>
    <property name="icon-size" type="uint" value="44"/>
    <property name="file-icons" type="empty">
      <property name="show-home" type="bool" value="true"/>
      <property name="show-filesystem" type="bool" value="true"/>
      <property name="show-trash" type="bool" value="false"/>
    </property>
  </property>
</channel>
`,
          'utf8'
        );
      }
    } catch (err) {
      serverLogger.warn('noVNC', `XFCE4 desktop app setup notice: ${err}`);
    }
  }

  private isDisplayLockedByLiveProcess(displayNum: number): boolean {
    try {
      const lockFile = `/tmp/.X${displayNum}-lock`;
      if (!fs.existsSync(lockFile)) return false;
      const pid = Number(fs.readFileSync(lockFile, 'utf8').trim());
      if (!Number.isInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private allocateDisplayForVm(vmId: string): Promise<VncDesktopSlot> {
    const run = this.allocQueue.then(async (): Promise<VncDesktopSlot> => {
      const existing = this.slots.get(vmId);
      if (existing) {
        return existing;
      }

      const usedDisplayNums = new Set<number>();
      for (const s of this.slots.values()) {
        usedDisplayNums.add(s.displayNum);
      }

      let chosenNum: number | null = null;
      for (let n = MIN_DISPLAY_NUM; n <= MAX_DISPLAY_NUM; n++) {
        if (usedDisplayNums.has(n)) continue;
        const port = 5900 + n;
        const owner = this.readDisplayOwner(n);
        const portOpen = await this.isPortOpen(port, '127.0.0.1', 200);
        if (portOpen) {
          if (owner === vmId) {
            chosenNum = n;
            break;
          }
          // Port is actively held by another VM or external process -> strictly skip so VMs never share desktops!
          continue;
        }
        if (owner && owner !== vmId && this.isDisplayLockedByLiveProcess(n)) {
          continue;
        }
        chosenNum = n;
        break;
      }

      if (chosenNum === null) {
        throw new Error('No free VNC displays remaining (displays :1..:64 exhausted).');
      }

      this.writeDisplayOwner(chosenNum, vmId);
      const homeDir = this.getHomeDirForVm(vmId);
      const slot: VncDesktopSlot = {
        vmId,
        displayNum: chosenNum,
        display: `:${chosenNum}`,
        port: 5900 + chosenNum,
        homeDir,
        xServerProc: null,
        wmProc: null,
        desktopConfigured: false,
      };
      this.slots.set(vmId, slot);
      return slot;
    });

    this.allocQueue = run.catch(() => undefined);
    return run;
  }

  public async ensureDebianVncDesktop(vmId = 'vm-moon-win-01'): Promise<VncDesktopStatus> {
    const inflight = this.startingPromises.get(vmId);
    if (inflight) {
      return inflight;
    }
    const promise = this.startInternal(vmId).finally(() => {
      this.startingPromises.delete(vmId);
    });
    this.startingPromises.set(vmId, promise);
    return promise;
  }

  private async startInternal(vmId: string): Promise<VncDesktopStatus> {
    this.binaryPath = this.detectVncServerBinary();
    const fallbackHome = this.getHomeDirForVm(vmId);

    if (!this.binaryPath) {
      return {
        available: false,
        running: false,
        vmId,
        host: '127.0.0.1',
        port: DEFAULT_VNC_PORT,
        display: DEFAULT_VNC_DISPLAY,
        homeDir: fallbackHome,
        desktop: 'XFCE4',
        binary: null,
        error: 'Xtigervnc/Xvnc binary is not installed in container.',
      };
    }

    let slot: VncDesktopSlot;
    try {
      slot = await this.allocateDisplayForVm(vmId);
    } catch (err) {
      return {
        available: true,
        running: false,
        vmId,
        host: '127.0.0.1',
        port: DEFAULT_VNC_PORT,
        display: DEFAULT_VNC_DISPLAY,
        homeDir: fallbackHome,
        desktop: 'XFCE4 (Xtigervnc)',
        binary: this.binaryPath,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!slot.desktopConfigured) {
      this.configureXfceDesktopEnvironment(slot.homeDir);
      slot.desktopConfigured = true;
    }
    vmAudioService.ensureVmAudioSetup(vmId, slot.homeDir);

    const alreadyUp = await this.isPortOpen(slot.port, '127.0.0.1', 350);
    if (alreadyUp) {
      this.writeDisplayOwner(slot.displayNum, vmId);
      this.ensureXfceSessionRunning(slot);
      return {
        available: true,
        running: true,
        vmId,
        host: '127.0.0.1',
        port: slot.port,
        display: slot.display,
        homeDir: slot.homeDir,
        desktop: `XFCE4 (Xtigervnc ${slot.display})`,
        binary: this.binaryPath,
      };
    }

    this.cleanStaleXLock(slot.displayNum);
    this.writeDisplayOwner(slot.displayNum, vmId);

    try {
      const safeId = vmAudioService.sanitizeVmId(vmId);
      const logOut = fs.openSync(`/tmp/xtigervnc-${safeId}.log`, 'a');
      const proc = spawn(
        this.binaryPath,
        [
          slot.display,
          '-localhost',
          'yes',
          '-rfbport',
          String(slot.port),
          '-SecurityTypes',
          'None',
          '-UseBlacklist=0',
          '-BlacklistThreshold=0',
          '-BlacklistTimeout=0',
          '-geometry',
          '1280x720',
          '-depth',
          '24',
          '-AlwaysShared',
          '-AcceptSetDesktopSize=1',
          '-desktop',
          `Moon Studio Debian 12 (${vmId})`,
        ],
        {
          env: {
            ...process.env,
            HOME: slot.homeDir,
          },
          detached: true,
          stdio: ['ignore', logOut, logOut],
        }
      );
      proc.unref();
      slot.xServerProc = proc;

      proc.once('exit', (code) => {
        if (slot.xServerProc === proc) {
          slot.xServerProc = null;
        }
        serverLogger.warn('noVNC', `Xtigervnc ${slot.display} for VM ${vmId} exited with code ${code}`, vmId);
      });

      let portReady = false;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        if (await this.isPortOpen(slot.port, '127.0.0.1', 300)) {
          portReady = true;
          break;
        }
      }

      if (!portReady) {
        return {
          available: true,
          running: false,
          vmId,
          host: '127.0.0.1',
          port: slot.port,
          display: slot.display,
          homeDir: slot.homeDir,
          desktop: `XFCE4 (Xtigervnc ${slot.display})`,
          binary: this.binaryPath,
          error: `Xtigervnc failed to bind 127.0.0.1:${slot.port} in time.`,
        };
      }

      if (fs.existsSync('/usr/bin/xsetroot')) {
        try {
          spawnSync('/usr/bin/xsetroot', ['-solid', '#0f172a'], {
            env: { ...process.env, DISPLAY: slot.display, HOME: slot.homeDir },
            timeout: 1000,
          });
        } catch {
          // ignore
        }
      }

      serverLogger.info(
        'noVNC',
        `Isolated TigerVNC desktop active for VM ${vmId} on 127.0.0.1:${slot.port} (${slot.display})`,
        vmId
      );
      this.ensureXfceSessionRunning(slot);
      await new Promise((r) => setTimeout(r, 900));

      return {
        available: true,
        running: true,
        vmId,
        host: '127.0.0.1',
        port: slot.port,
        display: slot.display,
        homeDir: slot.homeDir,
        desktop: `XFCE4 (Xtigervnc ${slot.display})`,
        binary: this.binaryPath,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      serverLogger.warn('noVNC', `Failed to start Xtigervnc for VM ${vmId}: ${msg}`, vmId);
      return {
        available: true,
        running: false,
        vmId,
        host: '127.0.0.1',
        port: slot.port,
        display: slot.display,
        homeDir: slot.homeDir,
        desktop: `XFCE4 (Xtigervnc ${slot.display})`,
        binary: this.binaryPath,
        error: msg,
      };
    }
  }

  private ensureXfceSessionRunning(slot: VncDesktopSlot): void {
    if (!slot.desktopConfigured) {
      this.configureXfceDesktopEnvironment(slot.homeDir);
      slot.desktopConfigured = true;
    }

    if (slot.wmProc && !slot.wmProc.killed && slot.wmProc.exitCode === null) {
      return;
    }

    const startwm = fs.existsSync('/usr/bin/startxfce4') ? '/usr/bin/startxfce4' : null;
    if (!startwm) return;

    this.ensureXfwmNoCompositor(slot.homeDir);

    try {
      const safeId = vmAudioService.sanitizeVmId(slot.vmId);
      const wmLog = fs.openSync(`/tmp/xfce-vnc-${safeId}.log`, 'a');
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        DISPLAY: slot.display,
        HOME: slot.homeDir,
        USER: process.env.USER || 'root',
        XDG_SESSION_TYPE: 'x11',
        XDG_CURRENT_DESKTOP: 'XFCE',
        DESKTOP_SESSION: 'xfce',
      };
      delete env.DBUS_SESSION_BUS_ADDRESS;

      const launcher = fs.existsSync('/usr/bin/dbus-launch')
        ? spawn('/usr/bin/dbus-launch', ['--exit-with-session', startwm], {
            env,
            detached: true,
            stdio: ['ignore', wmLog, wmLog],
          })
        : spawn(startwm, [], {
            env,
            detached: true,
            stdio: ['ignore', wmLog, wmLog],
          });

      launcher.unref();
      slot.wmProc = launcher;
      launcher.once('exit', () => {
        if (slot.wmProc === launcher) {
          slot.wmProc = null;
        }
      });
      serverLogger.info('noVNC', `Started isolated XFCE4 desktop session for VM ${slot.vmId} on DISPLAY=${slot.display}`, slot.vmId);
    } catch (err) {
      serverLogger.warn('noVNC', `XFCE4 launch notice for VM ${slot.vmId}: ${err}`, slot.vmId);
    }
  }

  public stopVncDesktopForVm(vmId: string): void {
    const slot = this.slots.get(vmId);
    this.slots.delete(vmId);
    vmAudioService.stopVmAudio(vmId);

    if (slot) {
      if (slot.wmProc && !slot.wmProc.killed) {
        try {
          slot.wmProc.kill('SIGTERM');
        } catch {}
      }
      if (slot.xServerProc && !slot.xServerProc.killed) {
        try {
          slot.xServerProc.kill('SIGTERM');
        } catch {}
        const procRef = slot.xServerProc;
        setTimeout(() => {
          try {
            if (procRef.exitCode === null) procRef.kill('SIGKILL');
          } catch {}
        }, 400).unref();
      }
      this.removeDisplayOwner(slot.displayNum, vmId);
      setTimeout(() => this.cleanStaleXLock(slot.displayNum), 500).unref();
    }

    const homeDir = slot?.homeDir || this.getHomeDirForVm(vmId);
    try {
      if (fs.existsSync(homeDir)) {
        fs.rmSync(homeDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup failures
    }
  }

  public getStatusSync(vmId = 'vm-moon-win-01'): VncDesktopStatus {
    const slot = this.slots.get(vmId);
    if (!slot) {
      return {
        available: Boolean(this.binaryPath),
        running: false,
        vmId,
        host: '127.0.0.1',
        port: DEFAULT_VNC_PORT,
        display: DEFAULT_VNC_DISPLAY,
        homeDir: this.getHomeDirForVm(vmId),
        desktop: 'XFCE4 (Xtigervnc)',
        binary: this.binaryPath,
      };
    }
    return {
      available: Boolean(this.binaryPath),
      running: Boolean(slot.xServerProc && !slot.xServerProc.killed && slot.xServerProc.exitCode === null),
      vmId,
      host: '127.0.0.1',
      port: slot.port,
      display: slot.display,
      homeDir: slot.homeDir,
      desktop: `XFCE4 (Xtigervnc ${slot.display})`,
      binary: this.binaryPath,
    };
  }
}

export const vncDesktopService = new VncDesktopService();
