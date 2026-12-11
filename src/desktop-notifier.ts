import { spawn } from 'node:child_process';

// Values are passed as argv, never interpolated into AppleScript or a shell command.
export const notificationScript = 'on run argv\n display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"\nend run';
export type DesktopNotifier = { supported: boolean; send: (title: string, body: string) => Promise<void> };
export function createDesktopNotifier(): DesktopNotifier {
  return { supported: process.platform === 'darwin', async send(title, body) {
    if (process.platform !== 'darwin') throw new Error('当前原生桌面提示仅支持 macOS。');
    const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 1000);
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/osascript', ['-e', notificationScript, clean(title), clean(body)],
        { shell: false, stdio: 'ignore' });
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('桌面提示提交超时。')); }, 5000);
      child.once('error', () => { clearTimeout(timer); reject(new Error('无法启动 macOS 桌面提示。')); });
      child.once('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('macOS 桌面提示提交失败。')); });
    });
  } };
}
