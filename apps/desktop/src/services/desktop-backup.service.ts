import { open, save } from '@tauri-apps/api/dialog';
import { invoke } from '@tauri-apps/api/tauri';
import { isDesktopTauriRuntime } from './tauri-runtime';

const backupFilter = [{ name: 'VPOS Desktop backup', extensions: ['db'] }];

export const desktopBackupService = {
  isAvailable: isDesktopTauriRuntime,

  async backup(): Promise<boolean> {
    const path = await save({
      title: 'Save VPOS Desktop backup',
      defaultPath: `vpos-desktop-${new Date().toISOString().replace(/[:.]/g, '-')}.db`,
      filters: backupFilter
    });
    if (!path) return false;
    await invoke('desktop_backup_local_data', { path });
    return true;
  },

  async selectRestoreFile(): Promise<string | null> {
    const path = await open({ title: 'Select VPOS Desktop backup', filters: backupFilter, multiple: false });
    return typeof path === 'string' ? path : null;
  },

  async restore(path: string): Promise<void> {
    await invoke('desktop_restore_local_data', { path });
  }
};
