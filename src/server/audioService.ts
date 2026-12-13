import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync, ChildProcess } from 'node:child_process';
import { serverLogger } from './logger';

export type AudioSubscriber = (pcmChunk: Buffer) => void;

interface VmAudioSession {
  vmId: string;
  safeId: string;
  fifoPath: string;
  homeDir: string;
  sampleRate: number;
  channels: number;
  subscribers: Set<AudioSubscriber>;
  readerProc: ChildProcess | null;
  keepAliveFd: number | null;
}

export class VmAudioService {
  private sessions: Map<string, VmAudioSession> = new Map();

  public sanitizeVmId(vmId: string): string {
    return String(vmId || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64) || 'default';
  }

  public getAlsaConfigContent(fifoPath: string): string {
    return `# Moon Studio Per-VM Isolated ALSA Capture Configuration
pcm.!default {
  type plug
  slave {
    pcm "moonfile"
    format S16_LE
    rate 44100
    channels 2
  }
}

pcm.moonfile {
  type file
  slave.pcm "null"
  file "${fifoPath}"
  format "raw"
  truncate true
}

ctl.!default {
  type null
}
`;
  }

  public ensureVmAudioSetup(vmId: string, homeDir: string): VmAudioSession {
    const existing = this.sessions.get(vmId);
    if (existing) {
      if (existing.homeDir !== homeDir) {
        existing.homeDir = homeDir;
        this.writeAsoundrc(homeDir, existing.fifoPath);
      }
      return existing;
    }

    const safeId = this.sanitizeVmId(vmId);
    const fifoPath = `/tmp/moon-audio-${safeId}.pcm`;

    try {
      fs.mkdirSync(homeDir, { recursive: true });
    } catch {
      // ignore
    }

    this.ensureFifo(fifoPath);
    this.writeAsoundrc(homeDir, fifoPath);

    const session: VmAudioSession = {
      vmId,
      safeId,
      fifoPath,
      homeDir,
      sampleRate: 44100,
      channels: 2,
      subscribers: new Set(),
      readerProc: null,
      keepAliveFd: null,
    };

    this.sessions.set(vmId, session);
    return session;
  }

  private ensureFifo(fifoPath: string): void {
    try {
      if (fs.existsSync(fifoPath)) {
        const stat = fs.lstatSync(fifoPath);
        if (!stat.isFIFO()) {
          fs.unlinkSync(fifoPath);
        } else {
          return;
        }
      }
      spawnSync('mkfifo', ['-m', '0666', fifoPath], { stdio: 'ignore', timeout: 1000 });
    } catch (err) {
      serverLogger.warn('Audio', `Could not create audio FIFO ${fifoPath}: ${err}`);
    }
  }

  private writeAsoundrc(homeDir: string, fifoPath: string): void {
    try {
      const asoundrcPath = path.join(homeDir, '.asoundrc');
      fs.writeFileSync(asoundrcPath, this.getAlsaConfigContent(fifoPath), 'utf8');
    } catch (err) {
      serverLogger.warn('Audio', `Failed writing .asoundrc in ${homeDir}: ${err}`);
    }
  }

  private startReaderIfNeeded(session: VmAudioSession): void {
    if (session.readerProc && !session.readerProc.killed && session.readerProc.exitCode === null) {
      return;
    }

    this.ensureFifo(session.fifoPath);

    try {
      // Keep a RW descriptor open so writers (Chromium/apps) never block or receive EPIPE when readers connect/disconnect
      if (session.keepAliveFd === null && fs.existsSync(session.fifoPath)) {
        session.keepAliveFd = fs.openSync(session.fifoPath, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
      }
    } catch {
      // ignore if FIFO open fails
    }

    if (!fs.existsSync(session.fifoPath)) return;

    const reader = spawn('cat', [session.fifoPath], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    session.readerProc = reader;

    reader.stdout?.on('data', (chunk: Buffer) => {
      if (!chunk || chunk.length === 0) return;
      for (const sub of session.subscribers) {
        try {
          sub(chunk);
        } catch {
          // ignore subscriber error
        }
      }
    });

    reader.once('exit', () => {
      if (session.readerProc === reader) {
        session.readerProc = null;
      }
      if (session.subscribers.size > 0) {
        setTimeout(() => {
          if (session.subscribers.size > 0 && this.sessions.has(session.vmId)) {
            this.startReaderIfNeeded(session);
          }
        }, 250).unref();
      }
    });
  }

  public subscribe(vmId: string, homeDir: string, listener: AudioSubscriber): () => void {
    const session = this.ensureVmAudioSetup(vmId, homeDir);
    session.subscribers.add(listener);
    this.startReaderIfNeeded(session);

    return () => {
      session.subscribers.delete(listener);
      if (session.subscribers.size === 0 && session.readerProc) {
        try {
          session.readerProc.kill('SIGTERM');
        } catch {
          // ignore
        }
        session.readerProc = null;
      }
    };
  }

  public isAudioPipelineAvailable(): boolean {
    return fs.existsSync('/usr/share/alsa/alsa.conf') || fs.existsSync('/usr/bin/ffmpeg');
  }

  public async playVerificationChime(vmId: string, homeDir: string): Promise<{ success: boolean; message: string }> {
    const session = this.ensureVmAudioSetup(vmId, homeDir);
    this.startReaderIfNeeded(session);

    if (fs.existsSync('/usr/bin/ffmpeg')) {
      const ffmpegResult = await new Promise<{ success: boolean; message: string }>((resolve) => {
        const proc = spawn(
          '/usr/bin/ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=587.33:sample_rate=44100:duration=0.16',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=880:sample_rate=44100:duration=0.18',
            '-filter_complex',
            '[0:a][1:a]concat=n=2:v=0:a=1',
            '-ac',
            '2',
            '-ar',
            '44100',
            '-f',
            'alsa',
            'default',
          ],
          {
            env: {
              ...process.env,
              HOME: session.homeDir,
            },
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        );

        let errOut = '';
        proc.stderr?.on('data', (d) => {
          errOut += d.toString('utf8');
        });
        proc.once('exit', (code) => {
          if (code === 0) {
            resolve({ success: true, message: 'Đã phát âm thanh kiểm tra qua ALSA -> Web Audio.' });
          } else {
            resolve({ success: false, message: errOut.trim() || `ffmpeg exited with code ${code}` });
          }
        });
        setTimeout(() => {
          try {
            proc.kill('SIGKILL');
          } catch {}
          resolve({ success: false, message: 'Audio test chime timed out.' });
        }, 4000).unref();
      });

      if (ffmpegResult.success) {
        return ffmpegResult;
      }
      serverLogger.warn('Audio', `ffmpeg ALSA test chime fallback (${ffmpegResult.message})`);
    }

    // Fallback: synthesize a gentle stereo S16LE chime directly into subscribers
    const sampleRate = 44100;
    const durationSec = 0.25;
    const totalSamples = Math.floor(sampleRate * durationSec);
    const pcm = Buffer.allocUnsafe(totalSamples * 4);
    for (let i = 0; i < totalSamples; i++) {
      const freq = i < totalSamples / 2 ? 587.33 : 880;
      const env = Math.sin((Math.PI * i) / totalSamples);
      const val = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * 0.22 * env * 32767);
      pcm.writeInt16LE(val, i * 4);
      pcm.writeInt16LE(val, i * 4 + 2);
    }
    for (const sub of session.subscribers) {
      try {
        sub(pcm);
      } catch {}
    }
    return { success: true, message: 'Đã phát âm thanh kiểm tra PCM trực tiếp.' };
  }

  public stopVmAudio(vmId: string): void {
    const session = this.sessions.get(vmId);
    if (!session) return;
    this.sessions.delete(vmId);
    if (session.readerProc) {
      try {
        session.readerProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      session.readerProc = null;
    }
    if (session.keepAliveFd !== null) {
      try {
        fs.closeSync(session.keepAliveFd);
      } catch {
        // ignore
      }
      session.keepAliveFd = null;
    }
    try {
      if (fs.existsSync(session.fifoPath)) {
        fs.unlinkSync(session.fifoPath);
      }
    } catch {
      // ignore
    }
  }
}

export const vmAudioService = new VmAudioService();
