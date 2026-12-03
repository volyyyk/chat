/**
 * Backup Service
 * Encrypted cloud backup protected with a user password
 */

import { API_BASE_URL } from '../config/config';

class BackupService {
  /**
   * Create encrypted cloud backup
   * @param {string} password - User password used to encrypt the backup
   */
  static async create(token, password, confirmPassword, dataTypes = ['all'], type = 'manual') {
    try {
      const response = await fetch(API_BASE_URL + '/api/backups', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({
          name: type === 'auto' ? 'Автоматическая резервная копия' : 'Резервная копия',
          description: 'Зашифрованная резервная копия MedChat',
          password,
          confirmPassword,
          dataTypes,
          format: 'json',
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Backup failed');
      return { success: true, backup: data.data || data };
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

  /**
   * List backups
   */
  static async list(token, params = {}) {
    try {
      const query = Object.keys(params)
        .filter((k) => params[k])
        .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(params[k]))
        .join('&');
      const response = await fetch(API_BASE_URL + '/api/backups' + (query ? '?' + query : ''), {
        headers: { 'Authorization': 'Bearer ' + token },
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Failed to list backups');
      return { success: true, backups: data.data || [], pagination: data.pagination };
    } catch (err) {
      return { success: false, message: err.message, backups: [] };
    }
  }

  /**
   * Verify backup password before restore
   */
  static async verifyPassword(token, backupId, password) {
    try {
      const response = await fetch(API_BASE_URL + '/api/backups/verify-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({ backupId, password }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Verification failed');
      return { success: true, valid: !!(data.data ? data.data.valid : data.valid) };
    } catch (err) {
      return { success: false, message: err.message, valid: false };
    }
  }

  /**
   * Restore from backup
   */
  static async restore(token, backupId, password) {
    try {
      const response = await fetch(API_BASE_URL + '/api/backups/' + backupId + '/restore', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({ password }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Restore failed');
      return { success: true, restoreId: data.restoreId || (data.data ? data.data.restoreId : null) };
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

  /**
   * Delete backup
   */
  static async remove(token, backupId, password) {
    try {
      const response = await fetch(API_BASE_URL + '/api/backups/' + backupId, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({ password, permanent: true }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Failed to delete backup');
      return { success: true };
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

}

export const backupService = BackupService;
