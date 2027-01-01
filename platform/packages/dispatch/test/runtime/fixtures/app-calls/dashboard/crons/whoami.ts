import { defineScheduled } from 'void';
import { AppCallError, callApp } from 'void/apps';
import { cronCalls } from '../lib/cron-calls.ts';

export const cron = '0 * * * *';

// A cron has no person, so its call goes as the dashboard alone.
export default defineScheduled(async () => {
  try {
    const response = await callApp('inbox', '/api/whoami');
    cronCalls.push(await response.json());
  } catch (error) {
    cronCalls.push({ appCallError: error instanceof AppCallError ? error.code : String(error) });
  }
});
